import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BUNDLE_EXT, BUNDLE_FORMAT, BUNDLE_VERSION, readBundleInfo, writeBundle } from './format';
import type { BundleDeletedEntry, BundleHeader, BundleInfo, BundleMove, BundleSource } from './format';
import { bundleDirForMode } from './paths';
import { trashBundles } from './manage';
import type { BundleMode } from './paths';
import { baselineOfBundle, baselineOfFullBundle, listingHashOfFiles } from './baseline';
import { describeAnchorList, listFullAnchors, pickAnchor } from './anchor';
import type { BundleAnchor } from './anchor';
import { appendBundleLog } from './log';
import { noteBundleRemoved } from '../git/removals';
import { readPeers } from '../git/peers';
import type { PeerState } from '../git/peers';
import { DEFAULT_MTIME_TOLERANCE_MS, sameRecord } from '../sync/diff';
import { listFiles, removeFile, scanTree, statFile } from '../sync/disk';
import { VAULT_TRASH_DIR, excludePatterns } from '../sync/vault';
import { fingerprint } from '../sync/hash-cache';
import { cachedHash, copyRef, loadState, pruneHashes, raiseGeneration, saveState } from '../sync/state';
import type { PluginState, StateIdInfo, BundleLogEntry, BundleGhost } from '../sync/state';
import { computeStateId } from '../sync/state-id';
import type { Inventory, FileRecord } from '../sync/types';
import type { Logger } from '../utils/log';
import { toNative, dirnameRel } from '../utils/paths';
import { yieldIfDue, yieldToUi } from '../utils/async';
import type { PluginSettings } from '../settings/model';

/**
 * 导出同步包。
 *
 * 「仅改动」模式靠状态文件里记的**上次导出时的内容**算差集：
 * 变过的文件进包，没了的文件进 `deleted` 列表（并带上这些包的 base，
 * 让接收方能判断"我这边是不是也动过它"，动过就不删）。
 *
 * 只有包真正写完才推进版本与基准 —— 中途失败不能留下"已经导出过"的假记录，
 * 否则下一次「仅改动」会漏掉这批文件。
 */

export interface ExportOptions {
	settings: PluginSettings;
	log: Logger;
	vaultRoot: string;
	vaultName: string;
	stateFile: string;
	/**
	 * 导哪种包：`full` 完整备份 / `changes` 更新包。
	 *
	 * 从前是从设置里读一个"默认类型"下拉框，但那是**互斥**的语义 ——
	 * 用户要的是"完整备份和更新包各是一个独立选项，可以都要"。
	 * 所以改成由调用方明确指定，一次调用导一种，要两种就调两次。
	 */
	mode: 'full' | 'changes';
	/**
	 * 这次发号至少从它之后开始（git 远程仓库上已经看到别的机器报过更高的号时用）。
	 * 不管本机高水位多少，最终取较大值再 +1 —— 两台机器就不会各发一个同版本包。
	 */
	generationFloor?: number;
	/**
	 * **这次更新包从哪个状态开始**：`null` / 不填 ＝ 我状态里那份最新的（原来的行为）；
	 * 给一个**基准校验值**（16 位十六进制）＝ 接着**那一份**完整备份往后算。
	 *
	 * 给校验值而不是版本号的原因：版本号说的是"内容走到第几版"，两边的"第 32 版"
	 * 完全可能是两份不同的完整备份（用户实测实际出现过：按代选锚，对面报「基准不一致」）。
	 * 校验值（`bundle/baseline.ts`）才是"这是哪一份东西"的判据 —— 也就是对方
	 * 「更新记录」顶部那行「基准：第 N 版 · 校验值 xxxx」里那个值。
	 *
	 * **找不到那一份时明确报错**，绝不悄悄换一份：包头部记的 `baseGeneration` /
	 * `baselineHash` 决定接收方怎么比对，偷偷换一份等于骗它。
	 */
	baseFingerprint?: string | null;
	/**
	 * **这次更新包到哪个状态为止**：`null` / 不填 ＝ 最新（当前仓库）。
	 *
	 * 给一个基准校验值 ＝ 送到**那一份完整备份记着的那一刻**：内容取自那份包的负载
	 * （不是你现在的仓库 —— b 那一刻的版本可能早就被改过了）。于是能导一份
	 * "从 a 到 b"的差分更新包：对方仍使用 a ，接收就正好等于 b，内容校验值立即一致。
	 *
	 * 同样：**找不到就报错**，不悄悄改成"到最新" —— 那会把内容完全不同的包发给对方。
	 */
	toFingerprint?: string | null;
	/** 同步包文件夹；实际会写进它的 `full` / `changes` 子目录 */
	outDir: string;
	/**
	 * **这次导出的起点改成这一份清单**（`ui/bundle-modal.ts` 的"应用前先把本机改动存成包"会填）。
	 *
	 * 平时起点是"本机当前的这个版本"（`state.bundle.fullFiles`），从磁盘上找；这里给的是一份
	 * **合成出来的点**，磁盘上没有它对应的包 —— 它是"我马上要应用的那份包**送到**的那一点"
	 * （更新包：我这点 ＋ 它的条目 − 它点名的删除；完整备份：它自己的清单）。
	 *
	 * 需要这样绕开：严格同步会把我这儿"它那份里没有 / 跟它不一样的"东西全部换掉，
	 * 而这些**未必相对我自己的点算得出改动**。用户报过的现场：我这一点上有、对方那份完整备份里
	 * 没有的文件（我本地压根没动过它），按"我自己的点"算 `picked` 是空的 —— 存出来的包是**空的**，
	 * 等于什么都没存，而那条 `cp` 已经把它镜像走了。换成"以它送到的那一点为起点"之后，
	 * 这一环就是 **新点 → 新点 ＋ 我的东西**：我自己应用它＝把东西加回来，
	 * 发给对方（他换成新点上）应用＝同理。
	 */
	anchorOverride?: BundleAnchor;
	/**
	 * **本机什么都不推进**（与差分更新包一样）。
	 *
	 * 什么时候要：内容是"我现在的仓库"，但这一环送到的那一点**不是我导完之后使用的点** ——
	 * 应用前存下的那一份就是（存完还要去应用对方的包，目标版本是对方那一点）。
	 */
	frozen?: boolean;
	/** 配置目录名（运行时才知道，用户可能改过） */
	configDir?: string;
	/**
	 * **这些路径本次不用管**（`parkLocalChangesFor` 用它排掉"对方那份包已经处理了的"）。
	 *
	 * 需要排：存包时的起点是"对方那份包**送到**的那一点"，于是"我本地跟它不一样"的文件里
	 * 混着两种东西 —— **我改过的**（要存进包 ✓）和**我压根没动、只是比对方旧**的（对方包里
	 * 已经带上了新版本，马上就会被换成那一版 ✗）。后一种存进包只会帮倒忙：这一环再被应用时
	 * 会把对方的新版本**改回我的旧版本**。排掉这些版本之后剩下的正好是"我这一半"。
	 */
	skipPaths?: Iterable<string>;
	/**
	 * **即使相对起点没变过、也要装进包里**的路径（正常更新包只装"变过的"）。
	 *
	 * 只给"让对面撤销误改"这一种用途：对方在只拉模式下改了一个文件，而我们这边
	 * 相对基准**没变过** —— 正常导出不会带上它（"没变"不是改动），可对方需要的正是
	 * 我们这一版原样覆盖回去。条目照常带 `base`（基准里那一版），接收方比较时
	 * 会把它判成"本地改过"，先把误改移到回收目录、再写成我们的版本。
	 *
	 * 只对"从完整备份到最新"的更新包有效（差分更新包的内容由两份完整备份决定）。
	 */
	forcePaths?: Iterable<string>;
	/**
	 * **不要识别移动/改名**：把移动按"旧路径点名删除 + 新路径带内容写入"处理。
	 *
	 * 正常导出都该识别移动（省流量、包小）。唯一需要关掉的是"让只拉端撤销误改、
	 * 并把基准接回起点"这种恢复包：带 `moves` 的包，应用端倒推起点时没有反向移动
	 * 这条信息（`apply.ts` 的 `startPointOf`），`adoptBaseline` 会验不过 ——
	 * 对面内容虽然改对了，基准仍在使用它自己导出的那份上，下一次又不一致。
	 */
	noMoves?: boolean;
	/**
	 * **这些路径的内容不在仓库里**（内容校验值照这份表取）。
	 *
	 * 用在"起点是合成的那一份包"上（`anchorOverride`）：被对方那份包覆盖的路径上，
	 * 目标版本是**对方那一版**，而仓库里还是改动前的旧版本 —— 照仓库读会算出一个描述别的状态的编号。
	 */
	stateIdHashes?: ReadonlyMap<string, string>;
	/**
	 * 已经扫好的仓库清单。
	 * 同步刚扫完的话直接传进来复用 —— 少一次全库遍历，自动导出就几乎不花时间。
	 */
	inventory?: Inventory;
	/**
	 * 一次导出多个包时，把**先导出来的那些**写入来。
	 *
	 * 完整备份会清掉被它取代的旧更新包；万一哪个调用方反过来先导了更新包，
	 * 不把它排除掉的话，用户明明两个都勾了、最后却只剩完整备份一个。
	 * 现在两条调用链都按 `plannedExportModes` 先导完整备份，所以这是一道保险。
	 */
	keepPaths?: string[];
	/**
	 * 这一条导出记录**为什么而来**（写进「更新记录」那一行）。
	 *
	 * 流程自己发起的那次导出要写：应用前"先把我的改动存成包"——
	 * 不写的话用户在更新记录里看到一条来路不明的导出，会以为插件在乱写包
	 * （用户报过"我没看到改动的包"，当时就是没法从记录里识别出哪一条是它）。
	 */
	logNote?: string;
	/**
	 * 进度回调：`done / total` ＝ **已经打进包里的文件数 / 总文件数**，从 0 数到总数。
	 *
	 * 内部还有一步"算校验值"（给接收方做三方合并用），但那跟用户没关系、不占数字：
	 * 用户看到的就该是"这些文件打包了多少个"。
	 */
	onProgress?: (done: number, total: number, file: string) => void;
}

export interface ExportOutcome {
	/** null ＝ 没有内容可导出（仅改动模式下没有任何变化） */
	file: string | null;
	reason?: string;
	entryCount: number;
	deletedCount: number;
	/** 这一份包里有几个移动/改名操作（这些不占负载） */
	moveCount: number;
	/** 包里一共有多少个文件夹（含空文件夹） */
	dirCount: number;
	/** 其中空文件夹几个（这些是"不记就传不过去"的那些） */
	emptyDirCount: number;
	payloadBytes: number;
	durationMs: number;
	header: BundleHeader | null;
	/** 上一个包的 ID：界面上用来提示"对方该接的是这个" */
	parentBundleId: string | null;
	/** 实际写到磁盘上的文件大小 */
	fileBytes: number;
	/** 是不是"从一个基准一次带到最新"的更新包（差分更新包不算：它送到的是另一份完整备份） */
	cumulative: boolean;
	/**
	 * 这个包**的基准来源**（完整备份为 null：它自己就是那个点）。
	 * 界面上要写出来：光有版本号不一致号，校验值 + 内容校验值才识别得出是对方使用的哪一点。
	 */
	anchor: ExportAnchor | null;
	/** 这次同时删掉了哪些被取代的旧更新包（同一份起点重新导出的 / 被完整备份取代的，文件名，已排序） */
	superseded: string[];
	/**
	 * 这次同时**退休到回收站**的包（文件名，已排序）：它们的起点已经没有机器站着了。
	 *
	 * 与 `superseded` 分开：那一边是删（内容被新包完全覆盖），这一边是移到回收站
	 * （能恢复）—— 界面上要说清是哪一种，不然用户会以为包丢了。
	 */
	retired: string[];
	/**
	 * 留着没删的更新包，以及为什么（别的起点 / 别的分支 / 版本不比新包小 / 别的机器导的）。
	 * 界面上要如实说明 —— 不然用户会以为"清理开关没生效"，或者当成偶发 bug（报过）。
	 */
	keptChanges: { name: string; why: string }[];
	/**
	 * **该立新完整备份了** 的提醒（这一份要搬的字节数超过阈值时才有，其余是 null）：
	 * 整句由引擎算好（`baselineAdvice`），界面直接显示。
	 */
	advice: string | null;
}

/** 清理旧更新包的结果：删了哪些、退休到回收站哪些、留了哪些（留的要说清原因） */
export interface SupersededReport {
	removed: string[];
	/**
	 * **起点已经没人使用的包**（移到回收站，不是删）。
	 *
	 * 与 `removed` 分开报：那一边是"内容被这次导出完全覆盖"，删得安心；这一边只有
	 * "再也不可能被应用"这一个理由（应用一份包要求接收方仍使用它的起点），
	 * 所以走回收站、并且界面要说清是"退休"不是"取代"。
	 */
	retired: string[];
	kept: { name: string; why: string }[];
	/**
	 * 删掉的那些的明细：包 id + 依据（本机 apply 记录 / 对方 peer 记录的版本）。
	 *
	 * 需要有：两边的清理规则对称，但对账时需要看出"这一份为什么在那边被清了"。
	 * 写进 `debug.log`，也随导出结果返回（界面暂时只显示 `removed` 的条数）。
	 */
	details?: { name: string; bundleId: string | null; why: string }[];
}

/**
 * **起点是确定下来的** —— 界面上要说清"这一份为什么从这一点往外导"。
 *
 * 0.14 起只有两种来路（"自动接线头"那套随链条模型一起去掉了，
 * 见 `docs/reference_docs/technical_solution_docs/只有完整备份才算基准-实施计划.md`）：
 * - `self`：**本机当前使用的这一份完整备份**（`state.bundle.fullHash`）—— 默识别，也是绝大多数情况；
 * - `override`：调用方合成的那一点（"应用前先把本机改动存成包"上次处理）。
 * 用户在下拉里明确指定起点时，`anchor` 里那份就是指定的那份内容（`picked` 记 `explicit`）。
 */
export interface ExportStartInfo {
	picked: 'self' | 'explicit' | 'override';
	/** 本机当前使用的这一份完整备份（还没有过基准时 null） */
	mine: { generation: number; hash: string; name: string } | null;
}

/** 更新包基于的那份完整备份（界面上把"第几代 + 基准校验值 + 内容校验值 + 包名"都写出来） */
export interface ExportAnchor {
	/** 起点：从第几代开始 */
	generation: number;
	/**
	 * 起点那份完整备份的**基准校验值** —— 选起点依据的就是它：
	 * 对方「更新记录」顶部写着「基准：第 N 版 · 校验值 xxxx」，照那个选。
	 * （版本号说不出"我们是从哪一份完整备份分出来的"，只看代可能选到另一份东西 —— 用户实测实际出现过。）
	 */
	hash: string | null;
	file: string | null;
	name: string | null;
	/** 起点那份完整备份记的内容校验值（旧版本导的包没有 → null） */
	stateId: string | null;
	/** 终点到哪儿：`checkpoint` ＝ 某一份完整备份那一刻（不是当前仓库） */
	checkpoint: boolean;
	/** 终点版本：接收方应用之后到达的版本 */
	targetGeneration: number;
	/** 终点那份完整备份的基准校验值（只有差分更新包有） */
	targetHash: string | null;
	/** 起点是确定下来的（本机当前使用的这一份完整备份 / 用户指定 / 合成的那一点） */
	start?: ExportStartInfo;
}

/** 文件名里不能有的字符换成下划线（仓库名可能含 : / 之类） */
function safeName(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'vault';
}

/**
 * 每个文件最多记几个"我发出去过的版本"（见 `history` 那段）。
 *
 * 需要有上限：新模型下一份完整备份会被用很久（累积到该换基准为止），
 * 每导一次更新包就给每个改过的文件加一条记录 —— 不封顶的话状态文件会一直长
 * （它每次读写都要整个过一遍）。留最近这几版就够：对方手里多半是最新的那一两版，
 * 识别不出来时也只是一次多余的备份（进回收目录），不是丢数据。
 */
const HISTORY_LIMIT = 8;

/**
 * **该立新完整备份了**（用户拍板要的提醒）—— 更新包是"自起点那份完整备份累积"的，
 * 变大了就该换基准：这是新模型里唯一需要用户做的维护动作，也是包会变大的唯一节制阀
 * （换了基准，之后每一份更新包都从新完整备份重新算起）。
 *
 * 看的是**这一份实际要搬的字节数**（＝自起点那份完整备份以来的改动量），不是目录总大小。
 * 差分更新包不提醒（它的内容由两份完整备份决定，用户就是奔着那个终点去的）；
 * `limitMb <= 0` ＝ 关掉提醒（默认值见 `DEFAULT_SETTINGS.bundleSizeWarnLimit`）。
 * 返回整句，界面直接显示。
 */
export function baselineAdvice(
	mode: BundleMode,
	checkpoint: boolean,
	limitMb: number,
	payloadBytes: number,
	anchorGeneration: number | null,
): string | null {
	if (mode !== 'changes' || checkpoint) return null;
	if (!(limitMb > 0)) return null;
	const mb = payloadBytes / (1024 * 1024);
	if (mb < limitMb) return null;
	return `这一份更新包要搬 ${mb.toFixed(1)} MB（自第 ${anchorGeneration ?? '?'} 版那份完整备份以来累积的改动），`
		+ `已经超过 ${limitMb} MB。建议导一份新的完整备份当基准，之后的更新包会从它重新算起，小得多。`;
}

/**
 * 这些文件路径涉及到的**所有上级目录**（有文件的目录会随文件写入被顺带建出来，
 * 所以它们不算"空文件夹"）。差分更新包按终点那份包的清单算，普通包按当前仓库算。
 */
function dirsContainingPaths(paths: Iterable<string>): Set<string> {
	const covered = new Set<string>();
	for (const file of paths) {
		let dir = dirnameRel(file);
		while (dir) {
			if (covered.has(dir)) break;
			covered.add(dir);
			dir = dirnameRel(dir);
		}
	}
	return covered;
}

/**
 * 一次要导两种时**先导哪个**：**先完整备份、后更新包**。
 *
 * 顺序曾经是反的（先更新、后完整），那样会演出一幕很怪的戏：先按老基准算出一个更新包
 * ——同时把上一个更新包当成"被它取代的旧包"清掉——再导完整备份。用户看到的
 * 是"我那个老包没了，然后又生成了一个一模一样的"。
 *
 * 而完整备份一写完，它自己就是最新的基准：这时更新包按它算**必然是空的**。
 * 写一个谁都用不上的空包（接收方应用它什么也不会发生，还让人以为漏了什么），
 * 不如不写、并说清楚为什么。要"一个小文件传出去"就单独勾更新包，别同时勾完整备份。
 *
 * 两条调用链（手动导出弹窗 / 同步后的自动导出）都走这个函数，免得哪天又各写各的。
 */
export function plannedExportModes(want: { changes: boolean; full: boolean }): BundleMode[] {
	const modes: BundleMode[] = [];
	if (want.full) modes.push('full');
	if (want.changes) modes.push('changes');
	return modes;
}

/**
 * **仓库自上次导出以来动过没有**（判据与 `ui/actions.ts` 里"自动导出要不要写包"那条一致：
 * 大小 + 修改时间，2 秒容差；空文件夹也算）。
 *
 * 只给完整备份"要不要占新版本"用：没动过就说明这份内容上一代已经装过了，
 * 固化成基准是"换个基准"，不是"进入新一版"。
 * `state.bundle` 还没有时（第一次）算作动过 —— 那时确实是从零往前一步。
 */
function hasLocalChanges(state: PluginState, inventory: Inventory): boolean {
	const before = state.bundle?.files;
	if (!before) return true;
	if (inventory.files.size !== Object.keys(before).length) return true;
	for (const [file, record] of inventory.files) {
		const at = before[file];
		if (!at || !sameRecord(record, at, DEFAULT_MTIME_TOLERANCE_MS)) return true;
	}
	const dirs = new Set(state.bundle?.dirs ?? []);
	if (inventory.dirs.size !== dirs.size) return true;
	for (const dir of inventory.dirs) {
		if (!dirs.has(dir)) return true;
	}
	return false;
}

/**
 * **本机自基准以来改了什么** —— 只统计，不写盘。 *
 * 给"要不要换基准""立一份新完整备份"这类决定用的：用户得先看到"我这边有多少东西
 * 是基准里没有的"，才知道换掉基准会不会把没传出去的改动留在一份老包上。
 * 判据与导出挑成员同一条（大小 + 修改时间，2 秒容差），所以数字跟"下一次导更新包
 * 会装几个文件"一致。
 *
 * `null` ＝ 本机还没有基准（没导过、也没应用过完整备份），那就算不出来。
 */
export function describeLocalChanges(
	state: PluginState,
	inventory: Inventory,
): { changed: number; deleted: number } | null {
	const anchor = state.bundle?.fullFiles ?? null;
	if (!anchor) return null;
	let changed = 0;
	let deleted = 0;
	for (const [file, record] of inventory.files) {
		const at = anchor[file];
		if (!at || !sameRecord(record, at, DEFAULT_MTIME_TOLERANCE_MS)) changed++;
	}
	for (const file of Object.keys(anchor)) {
		if (!inventory.files.has(file)) deleted++;
	}
	return { changed, deleted };
}

/** 一次导出"要装什么"的挑选结果，连同后续要用的基准数据（**不写盘**） */
interface BundleWork {
	state: PluginState;
	inventory: Inventory;
	/** 上次导出 / 应用时仓库的内容：用来记"我发出去过哪几版"（`history`） */
	previous: Record<string, FileRecord>;
	/** 这次更新包**从哪一份完整备份**开始；还没立过基准时是 null */
	anchor: BundleAnchor | null;
	/** 起点是确定下来的（本机当前使用的这份内容 / 用户指定 / 合成的那一点）—— 界面上要说清 */
	start: ExportStartInfo | null;
	/**
	 * 这次更新包**到哪个状态为止**：
	 * - `null` ＝ 最新（当前仓库，含刚改的东西）—— 默识别；
	 * - 有值 ＝ 另一份完整备份：导的是"从起点到那一份"的差量，内容取自那份包的负载。
	 */
	target: BundleAnchor | null;
	/**
	 * 自起点那份完整备份以来、我发出去过的那些版本（每个文件一条版本记录）。
	 *
	 * 用处：对方仍使用其中某一版时识别得出"这是对方发过的，不是我改的"——
	 * 新模型下"接收方停在起点与最新之间某一版"是常态（他应用过上一份更新包）。
	 */
	history: Record<string, FileRecord[]>;
	picked: string[];
	deleted: BundleDeletedEntry[];
	/** 本次识别出来的移动/改名（不占负载，接收方直接改名） */
	moves: BundleMove[];
	/**
	 * **累积删除清单**（`state.bundle.ghosts`，0.17）：base 之后出现过、后来没了的路径。
	 * 每一份更新包都要点名它们（见 `prepareBundle` 里那段），换基准时清空。
	 */
	ghosts: Record<string, BundleGhost>;
	/**
	 * 这一份"从 a 到 b"的差分更新包**已经导过了**（`changes/` 里躺着一份一模一样的）：
	 * 记下那份包的文件名，调用方据此不重复生成（内容由两份完整备份决定，重新导出只是白写一遍）。
	 */
	existing: string | null;
}

/**
 * 这次更新包**从哪个状态**开始（**只读**）。
 *
 * 默判断（没指定）＝ **本机当前使用的这一份完整备份**（`state.bundle.fullHash`）：磁盘上还找得到它
 * 就把那份读回来 —— 报告里"起点 · 状态 xxxx"写的是**它**的编号，状态里那份只是"我记得的内容"。
 * 指定了校验值时去**磁盘上**把那份完整备份找回来（完整备份是还原点，一直躺在 `full/` 里）；
 * 找不到就报错 —— 换成"最新那份"会让包头部记错基准，接收方按它比对只会得出错误结论。
 */
async function resolveAnchor(options: ExportOptions, state: PluginState): Promise<BundleAnchor | null> {
	// 调用方合成的起点（"我马上要应用的那份包送到的那一点"）：磁盘上没有它，直接用它
	if (options.anchorOverride) return options.anchorOverride;
	const mineHash = state.bundle?.fullHash ?? null;
	const fromState: BundleAnchor | null = state.bundle?.fullFiles
		? {
			generation: state.bundle.fullGeneration ?? state.generation,
			hash: mineHash,
			files: state.bundle.fullFiles,
			emptyDirs: [],
			name: state.bundle.fullFile ?? '（状态里记着的那份完整备份，磁盘上已找不到）',
			file: '',
			stateId: state.stateId ?? null,
			mtime: 0,
		}
		: null;

	const requested = options.baseFingerprint ?? null;
	// 默认：**本机当前使用的这一份完整备份**。磁盘上还找得到它就把那份读回来 ——
	// 报告里"起点 · 状态 xxxx"要写的是**它**的编号（状态里那份只是"我记得的内容"）。
	if (requested === null) {
		if (mineHash) {
			const found = pickAnchor(await listFullAnchors(options.outDir, state.lineage), mineHash);
			if (found) return found;
		}
		return fromState;
	}
	// 要的就是我自己这份基准：直接用状态里的清单（那份包文件被移走 / 删了也照样能算）
	if (fromState && fromState.hash === requested) return fromState;

	const anchors = await listFullAnchors(options.outDir, state.lineage);
	const found = pickAnchor(anchors, requested);
	if (found) return found;

	throw new Error(
		`「更新包从哪个状态开始」选的是基准 ${requested}，但这个文件夹里没有这一份完整备份。`
		+ `${describeAnchorList(anchors)}。`
		+ '先把那份包复制进来（或从回收站恢复），'
		+ '或者把设置里「从哪个状态开始」改回「自动：本机现在的基准」',
	);
}

/** `resolveStart` 的结论：拿哪一份完整备份当起点、界面上怎么说 */
interface StartResolution {
	anchor: BundleAnchor;
	info: ExportStartInfo;
}

/**
 * 这次更新包**从哪一份完整备份往外导**（只读）—— 三种来路，一处说了算：
 *
 * 1. **合成的起点**（`anchorOverride`：应用前"先把我的改动存成包"上次处理）；
 * 2. **用户在下拉里指定了起点**（`baseFingerprint`）：找不到就报错，绝不悄悄换一份
 *    （包头部记的基准决定接收方怎么比对，偷偷换一份等于骗它）；
 * 3. **默认：本机当前使用的这一份完整备份**（`state.bundle.fullHash`）。
 *
 * "自动接在这条线的最新点后面"（0.13 那一项"严格顺序"）随链条模型一起去掉了：
 * 点只有完整备份了，没有"线头"可接 —— 从那份完整备份往外导时，
 * 新号仍然从高水位往后发（回退之后也不会撞历史上用过的号），
 * 见 `docs/reference_docs/technical_solution_docs/只有完整备份才算基准-实施计划.md`。
 */
async function resolveStart(options: ExportOptions, state: PluginState): Promise<StartResolution> {
	const mine = state.bundle?.fullHash
		? {
			generation: state.bundle.fullGeneration ?? state.generation,
			hash: state.bundle.fullHash,
			name: state.bundle.fullFile ?? '（状态里记着的那份包）',
		}
		: null;

	// ① 合成的起点：磁盘上没有它，直接用它（界面上不显示"起点是怎么来的"）
	if (options.anchorOverride) {
		return { anchor: options.anchorOverride, info: { picked: 'override', mine } };
	}
	const explicit = options.baseFingerprint !== null && options.baseFingerprint !== undefined;
	const anchor = await resolveAnchor(options, state);
	if (!anchor) {
		throw new Error(
			'还没有完整备份：更新包是两份完整备份之间的差量，没有起点就算不出来。'
			+ '请先导一份完整备份（对方也要先应用它）',
		);
	}
	return { anchor, info: { picked: explicit ? 'explicit' : 'self', mine } };
}

/**
 * 这次更新包**到哪个状态**为止（**只读**）。
 *
 * `null` ＝ 最新（当前仓库）；给了校验值就得在磁盘上找到那一份完整备份 ——
 * 找不到同样报错，不能悄悄改成"到最新"：那会把一份**内容完全不同**的包发给对方。
 */
async function resolveTarget(options: ExportOptions, state: PluginState): Promise<BundleAnchor | null> {
	const requested = options.toFingerprint ?? null;
	if (requested === null) return null;
	const anchors = await listFullAnchors(options.outDir, state.lineage);
	const found = pickAnchor(anchors, requested);
	if (found) return found;

	// 链条上的点（某份更新包落出的那一点）不再是状态 —— 0.14 起只有完整备份能当终点
	throw new Error(
		`「更新包到哪个状态为止」选的是校验值 ${requested}，但这个文件夹里没有这一份完整备份。`
		+ `${describeAnchorList(anchors)}。`
		+ '先把那份包复制进来（或从回收站恢复），'
		+ '或者把设置里「到哪个状态为止」改回「最新（当前仓库）」',
	);
}

/**
 * 从"旧路径没了 / 新路径出现"里识别出**移动/改名**。
 *
 * 条件是硬的：旧路径的内容记录（大小 + 修改时间）与新路径**完全一致**，而且这一对候选**唯一**；
 * 识别不出来（同名同大小、时间也一样那种重复文件）就老老实实按"删旧 + 装新的"走 —— 宁可包大，
 * 不乱配对。目录移动另外要求：整棵子树都是这样一一对应移动的（没有留下、没有多出、目标事先不存在）。
 *
 * 只用**记录**（大小/mtime），不读旧内容：`fs.rename` 会保留 mtime，正常的"移文件"都能识别出来；
 * 复制+删除导致 mtime 变了就识别不出 —— 那种情况装内容也不会错。
 */
function detectMovesByRecords(
	anchorFiles: Record<string, FileRecord>,
	inventory: Inventory,
	deleted: BundleDeletedEntry[],
	picked: string[],
	skip: Set<string>,
	/**
	 * 上一份状态（`state.bundle.files`）：只用来**排掉"本来就在那儿"的新路径**。
	 *
	 * 需要的原因：按记录配对时，同目录里两个大小/修改时间完全一样的文件会让配对**歧义**
	 * （例如 `一.md` 改名成 `一-改名.md`，旁边还躺着一个同样的 `三.md`）——
	 * 明明改的是名字，却被判成"删一个 + 加一个"。
	 *
	 * **只在"源上一份还在原处"时才排**：那说明这次改名是**这一轮**发生的，候选里那个
	 * "上一份就在这个路径上的"不是被搬过来的新身份（它只是没动过）。
	 * 反过来，源在上一份里已经不在原处 → 它上一份就被移动了（`previous` 里现在是**目标路径**）：
	 * 这时不能排 `previous` 里的路径，否则"从基准到现在的这一条移动"永远配不出来
	 * （真机：`vivaldi/vivaldi.md` 被上一份包搬成 `vivaldi.md`，累积包里只剩"删旧 + 加新"，
	 * 以基准为准上的机器就会把新文件重传一遍、而不是直接改名）。
	 */
	previous: Record<string, FileRecord> = {},
): { moves: BundleMove[]; removedFrom: Set<string>; removedTo: Set<string> } {
	const empty = { moves: [] as BundleMove[], removedFrom: new Set<string>(), removedTo: new Set<string>() };
	const oldCandidates = deleted.filter(item =>
		!skip.has(item.path)
		&& item.baseSize !== undefined
		&& item.baseMtime !== undefined
		&& !inventory.files.has(item.path));
	const newCandidates = picked.filter(file => !skip.has(file) && !anchorFiles[file]);
	if (oldCandidates.length === 0 || newCandidates.length === 0) return empty;

	// 按"大小相同 + mtime 在 2 秒容差内"一对一配对；同名同大小同时间（无法唯一）不猜。
	// 用容差而不是精确相等：应用包时 utimes 的毫秒精度可能和状态里记的差一点点，
	// 精确相等会让"已经搬过一次的文件"在下一轮识别不出来。
	interface Pair { from: string; to: string; record: FileRecord }
	const newRecords = newCandidates
		.map(file => ({ path: file, record: inventory.files.get(file) }))
		.filter((item): item is { path: string; record: FileRecord } => item.record !== undefined);
	const usedNew = new Set<string>();
	const pairedOld = new Set<string>();
	const pairs: Pair[] = [];
	const pairOld = (old: BundleDeletedEntry, candidates: typeof newRecords): void => {
		if (pairedOld.has(old.path)) return;
		const oldRecord = anchorFiles[old.path];
		if (!oldRecord) return;
		/**
		 * **源上一份还在原处**（`previous[old.path]` 有它）＝ 改名是这一轮才发生的：
		 * 候选里那些"上一份就已经在这个路径上"的不是被移动的身份，排除掉（消歧义）。
		 * 源上一份已经不在原处（上一份就移动了，`previous` 里是目标路径）→ **不排**，
		 * 否则"基准 → 现在"这条移动永远配不出来。
		 */
		const pool = previous[old.path] ? candidates.filter(item => !previous[item.path]) : candidates;
		const matches = pool.filter(item =>
			!usedNew.has(item.path)
			&& item.record.size === oldRecord.size
			&& Math.abs(item.record.mtime - oldRecord.mtime) <= DEFAULT_MTIME_TOLERANCE_MS);
		if (matches.length !== 1) return;
		const matched = matches[0]!;
		usedNew.add(matched.path);
		pairedOld.add(old.path);
		pairs.push({ from: old.path, to: matched.path, record: matched.record });
	};
	// 先按 basename 配：目录里有多份"大小/时间完全一样"的文件时，按记录配对会张冠李戴
	for (const old of oldCandidates) {
		pairOld(old, newRecords.filter(item => path.basename(item.path) === path.basename(old.path)));
	}
	// 剩下的按记录（大小 + 2 秒容差）唯一配对：改名会改 basename，靠这个匹配
	for (const old of oldCandidates) pairOld(old, newRecords);
	if (pairs.length === 0) return empty;

	/**
	 * 目录候选：拿"大小 + mtime 相同"的旧/新路径找**公共后缀**。
	 * `旧/sub/x` → `新/深/sub/x` 的公共后缀是 `sub/x`，前缀映射就是 `旧 → 新/深`。
	 * 这样即使目录里有多个大小/时间完全一样的文件（无法一一配对），也能识别出整目录移动；
	 * 真正的校验在下面按**相对路径**重做一遍，不靠这次配对。
	 */
	const candidates = new Map<string, { from: string; to: string }>();
	let budget = 4000;
	for (const pair of pairs) {
		const oldParts = pair.from.split('/');
		const newParts = pair.to.split('/');
		let suffix = 0;
		while (suffix < oldParts.length && suffix < newParts.length
			&& oldParts[oldParts.length - 1 - suffix] === newParts[newParts.length - 1 - suffix]) {
			suffix++;
		}
		if (suffix === 0) continue;
		const from = oldParts.slice(0, oldParts.length - suffix).join('/');
		const to = newParts.slice(0, newParts.length - suffix).join('/');
		if (from === '' || to === '') continue;
		candidates.set(`${from}\u0000${to}`, { from, to });
		if (--budget <= 0) break;
	}
	const pairByFrom = new Map(pairs.map(pair => [pair.from, pair]));

	const depth = (dir: string): number => dir.split('/').length;
	const claimed: { from: string; to: string }[] = [];
	const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
	const moves: BundleMove[] = [];
	const removedFrom = new Set<string>();
	const removedTo = new Set<string>();
	const consumed = new Set<Pair>();

	for (const candidate of [...candidates.values()].sort((a, b) => depth(a.from) - depth(b.from))) {
		if (claimed.some(item => overlaps(candidate.from, item.from) || overlaps(candidate.to, item.to))) continue;
		const oldPrefix = `${candidate.from}/`;
		const newPrefix = `${candidate.to}/`;
		const oldUnder = Object.keys(anchorFiles).filter(file => file.startsWith(oldPrefix));
		const newUnder = [...inventory.files.keys()].filter(file => file.startsWith(newPrefix));
		if (oldUnder.length === 0 || newUnder.length !== oldUnder.length) continue;
		if (Object.keys(anchorFiles).some(file => file.startsWith(newPrefix))) continue;
		if ([...inventory.files.keys()].some(file => file.startsWith(oldPrefix))) continue;
		let valid = true;
		for (const oldPath of oldUnder) {
			const toPath = newPrefix + oldPath.slice(oldPrefix.length);
			const oldRecord = anchorFiles[oldPath];
			const newRecord = inventory.files.get(toPath);
			if (!oldRecord || !newRecord || !sameRecord(newRecord, oldRecord, DEFAULT_MTIME_TOLERANCE_MS)) {
				valid = false;
				break;
			}
		}
		if (!valid) continue;
		moves.push({ from: candidate.from, to: candidate.to, kind: 'dir', files: oldUnder.length });
		claimed.push(candidate);
		for (const oldPath of oldUnder) {
			removedFrom.add(oldPath);
			const pair = pairByFrom.get(oldPath);
			if (pair) consumed.add(pair);
		}
		for (const newPath of newUnder) removedTo.add(newPath);
	}

	// 目录移动没有匹配掉的配对，就是文件级移动
	for (const pair of pairs) {
		if (consumed.has(pair)) continue;
		moves.push({
			from: pair.from,
			to: pair.to,
			kind: 'file',
			size: pair.record.size,
			mtime: pair.record.mtime,
		});
		removedFrom.add(pair.from);
		removedTo.add(pair.to);
	}

	return { moves, removedFrom, removedTo };
}

/**
 * 先按**路径**匹配整目录改名（内容改没改都行），剩下的再按记录匹配文件移动。
 *
 * 不能只按记录的原因：文件夹改名时如果里面有个文件同时被编辑，它的记录就变了，
 * 按记录配不上；而它显然也是"跟着文件夹移动过去"的。按相对路径（basename + 后缀）
 * 能给整棵子树配对：改过的文件照常带内容条目，没改的才真正"只移动、不传字节"。
 */
function detectMoves(
	anchorFiles: Record<string, FileRecord>,
	inventory: Inventory,
	deleted: BundleDeletedEntry[],
	picked: string[],
	skip: Set<string>,
	/** 上一份状态：只用来排掉"本来就在那儿"的新路径（见 `detectMovesByRecords` 那段） */
	previous: Record<string, FileRecord> = {},
): { moves: BundleMove[]; removedFrom: Set<string>; removedTo: Set<string> } {
	const oldCandidates = deleted.filter(item =>
		!skip.has(item.path)
		&& item.baseSize !== undefined
		&& item.baseMtime !== undefined
		&& !inventory.files.has(item.path));
	const newCandidates = picked.filter(file => !skip.has(file) && !anchorFiles[file]);
	if (oldCandidates.length === 0 || newCandidates.length === 0) {
		return { moves: [], removedFrom: new Set(), removedTo: new Set() };
	}
	const pickedSet = new Set(picked);
	const newByBase = new Map<string, string[]>();
	for (const file of newCandidates) {
		const base = path.basename(file);
		const list = newByBase.get(base);
		if (list) list.push(file);
		else newByBase.set(base, [file]);
	}
	const candidates = new Map<string, { from: string; to: string }>();
	for (const old of oldCandidates) {
		for (const file of newByBase.get(path.basename(old.path)) ?? []) {
			const oldParts = old.path.split('/');
			const newParts = file.split('/');
			let suffix = 0;
			while (suffix < oldParts.length && suffix < newParts.length
				&& oldParts[oldParts.length - 1 - suffix] === newParts[newParts.length - 1 - suffix]) {
				suffix++;
			}
			if (suffix === 0) continue;
			const from = oldParts.slice(0, oldParts.length - suffix).join('/');
			const to = newParts.slice(0, newParts.length - suffix).join('/');
			if (from === '' || to === '') continue;
			candidates.set(`${from}\u0000${to}`, { from, to });
		}
	}
	const depth = (dir: string): number => dir.split('/').length;
	const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
	const moves: BundleMove[] = [];
	const removedFrom = new Set<string>();
	const removedTo = new Set<string>();
	const claimed: { from: string; to: string }[] = [];
	for (const candidate of [...candidates.values()].sort((a, b) => depth(a.from) - depth(b.from))) {
		if (claimed.some(item => overlaps(candidate.from, item.from) || overlaps(candidate.to, item.to))) continue;
		const oldPrefix = `${candidate.from}/`;
		const newPrefix = `${candidate.to}/`;
		const oldUnder = Object.keys(anchorFiles).filter(file => file.startsWith(oldPrefix));
		const newUnder = [...inventory.files.keys()].filter(file => file.startsWith(newPrefix));
		if (oldUnder.length === 0 || newUnder.length === 0) continue;
		if (Object.keys(anchorFiles).some(file => file.startsWith(newPrefix))) continue;
		if ([...inventory.files.keys()].some(file => file.startsWith(oldPrefix))) continue;
		let valid = true;
		for (const oldPath of oldUnder) {
			const toPath = newPrefix + oldPath.slice(oldPrefix.length);
			if (!inventory.files.has(toPath)) {
				valid = false;
				break;
			}
		}
		if (!valid) continue;
		for (const newPath of newUnder) {
			const fromPath = oldPrefix + newPath.slice(newPrefix.length);
			if (!anchorFiles[fromPath] && !pickedSet.has(newPath)) {
				valid = false;
				break;
			}
		}
		if (!valid) continue;
		moves.push({ from: candidate.from, to: candidate.to, kind: 'dir', files: oldUnder.length });
		claimed.push(candidate);
		for (const oldPath of oldUnder) removedFrom.add(oldPath);
		for (const newPath of newUnder) {
			const oldRecord = anchorFiles[oldPrefix + newPath.slice(newPrefix.length)];
			const newRecord = inventory.files.get(newPath);
			// 只有"内容没变"的路径才从 picked 里拿掉；改过/新增的仍要带内容
			if (oldRecord && newRecord && sameRecord(newRecord, oldRecord, DEFAULT_MTIME_TOLERANCE_MS)) {
				removedTo.add(newPath);
			}
		}
	}

	const oldLeft = deleted.filter(item => !removedFrom.has(item.path));
	const newLeft = picked.filter(file => !removedTo.has(file));
	const byRecords = detectMovesByRecords(anchorFiles, inventory, oldLeft, newLeft, skip, previous);
	const seen = new Set(moves.map(move => `${move.kind}\u0000${move.from}\u0000${move.to}`));
	for (const move of byRecords.moves) {
		const key = `${move.kind}\u0000${move.from}\u0000${move.to}`;
		if (seen.has(key)) continue;
		seen.add(key);
		moves.push(move);
	}
	for (const file of byRecords.removedFrom) removedFrom.add(file);
	for (const file of byRecords.removedTo) removedTo.add(file);
	return { moves, removedFrom, removedTo };
}

/**
 * 算这次要装什么（**纯计算，不写盘**）。
 *
 * `exportBundle` 与「导出预览」共用它 —— 预览要能把"会装进去哪些文件、会点名删哪些"
 * 摊开给人看；两条路各写一遍挑选逻辑的话，迟早会出现"预览说一套、实际导另一套"。
 */
async function prepareBundle(options: ExportOptions, mode: BundleMode): Promise<BundleWork> {
	const exclude = excludePatterns(options.settings.excludePatterns, options.configDir);
	const state = await loadState(options.stateFile);
	const inventory = options.inventory
		?? await scanTree(options.vaultRoot, { exclude, skipTopLevelDirs: [VAULT_TRASH_DIR] });

	/**
	 * 上次导出 / 应用时仓库的内容（`state.bundle.files`）。
	 *
	 * 现在它只用来记**中间版本**（`history`）：我上一次发出去的是哪一版要带上，
	 * 对方仍使用其中某一版时才识别得出"这是对方发过的，不是我改的"（见下面 base 那段）。
	 */
	const previous = state.bundle?.files ?? {};
	/**
	 * 这次更新包**从哪一份完整备份往外导**（只读）。默认 ＝ **本机当前使用的这一份**
	 * （`state.bundle.fullHash`）—— 0.14 起没有"自动接线头"那回事了，见 `resolveStart`。
	 */
	const start = mode === 'changes' ? await resolveStart(options, state) : null;
	const anchor: BundleAnchor | null = start?.anchor ?? null;
	/** 这次更新包到哪个状态为止（null ＝ 最新，也就是当前仓库） */
	const target = mode === 'changes' ? await resolveTarget(options, state) : null;
	/** 自起点那份完整备份以来、我发出去过的那些版本（每个文件一条版本记录，见下面 `nextHistory`） */
	const history = state.bundle?.history ?? {};
	/**
	 * 条目 / 删除项的 `base` **一律取起点那份完整备份里的版本**：
	 * 接收方就以那份完整备份为基准（`checkAncestor` 要求包的起点与本机基准严格相等），
	 * 它手里是这个文件的哪一版，只有那份清单知道。
	 *
	 * 用"我上次导出的内容"当 base 的后果（已经遇到）：对方正常的旧版本被判成"它也改过"，
	 * 满屏冲突副本。至于它仍使用**我发过的某一版**上（应用过一份更新包，这是新模型下的常态），
	 * 由条目的 `history` 负责识别出来 —— 见 `apply.ts` 的 `matchesHistory`，不靠 base。
	 */
	const anchorFiles = anchor?.files ?? null;

	if (mode === 'changes' && !anchorFiles) {
		throw new Error(
			'还没有完整备份：更新包是两份完整备份之间的差量，没有起点就算不出来。'
			+ '请先导一份完整备份（对方也要先应用它）',
		);
	}

	// ------------------------------------------------------ 挑出要装进包的文件
	let picked: string[] = [];
	let deleted: BundleDeletedEntry[] = [];
	/** 本次不用管的路径（见 `ExportOptions.skipPaths`）：起点/终点两侧的比较都跳过这些对象 */
	const skip = new Set(options.skipPaths ?? []);
	const pushDeleted = (file: string, base: FileRecord) => {
		if (skip.has(file)) return;
		const baseHash = cachedHash(state, file, base);
		deleted.push({
			path: file,
			baseSize: base.size,
			baseMtime: base.mtime,
			...(baseHash ? { baseHash } : {}),
		});
	};

	if (mode === 'full') {
		picked.push(...[...inventory.files.keys()].filter(file => !skip.has(file)));
	} else if (target) {
		// 「从 a 到 b」的差量：两边都是**完整清单**，直接比两份清单 ——
		// 跟当前仓库没关系（b 那一刻的内容可能早就被改过了，它只存在于 b 那份包里）。
		for (const [file, atTarget] of Object.entries(target.files)) {
			if (skip.has(file)) continue;
			const atAnchor = anchorFiles?.[file];
			if (!atAnchor || !sameRecord(atTarget, atAnchor, DEFAULT_MTIME_TOLERANCE_MS)) picked.push(file);
		}
		for (const [file, atAnchor] of Object.entries(anchorFiles ?? {})) {
			if (target.files[file]) continue;
			// 到 b 为止它已经不在了 → 点名删除；仍使用 a 的接收方手里就是 a 那一版
			pushDeleted(file, atAnchor);
		}
	} else {
		// 成员：**自起点那份完整备份以来变过的**（新模型下这一份就是累积的：
		// 中间发过几份更新包也不会变薄，换基准靠"导一份新完整备份"来整理）。
		for (const [file, record] of inventory.files) {
			if (skip.has(file)) continue;
			const atAnchor = anchorFiles?.[file];
			if (!atAnchor || !sameRecord(record, atAnchor, DEFAULT_MTIME_TOLERANCE_MS)) picked.push(file);
		}
		// 删除清单同理：自起点那份完整备份以来"没了"的文件（起点那一侧的接收方手里就是起点那一版）
		for (const [file, atAnchor] of Object.entries(anchorFiles ?? {})) {
			if (inventory.files.has(file)) continue;
			pushDeleted(file, atAnchor);
		}
	}
	picked.sort();

	// 「从 a 到 b」的包，内容由**两份完整备份**决定，重新导出只会写出一个一模一样的文件 ——
	// 已经躺在 changes/ 里就直说，别写（自动导出那种方式尤其要紧：它会一轮接一轮地执行）
	const existing = target ? await findExistingCheckpoint(options, state, anchor, target) : null;

	/**
	 * **改名/移动识别**（0.17：只处理「基准 → 现在」这一层）。
	 *
	 * 更新包是**自起点那份完整备份算起的累积差量**，所以包里只放"从起点清单直接变成现在"
	 * 的那几条操作：中间改过几次名，由 `detectMoves(anchorFiles, …)` 一次配对成「旧 → 最终」。
	 *
	 * **不再带"上一份状态 → 现在"的链式移动**（`chainMoves`）—— 上一部分是"按顺序演一遍历史"：
	 * 应用端得靠影子清单、靠 `previous` 里的中间路径逐跳复现，真机上报过好几次
	 * 「包里要把 X 改名成 Y，但本地两个路径都不在」「改名之后旧文件夹又回来了」。
	 * 中间路径现在走**删除清单**（`state.bundle.ghosts` 那份累积清单会点名这些清单），
	 * 仍使用中间某一跳的机器按 `header.deleted` 里那一份当源（见 `apply.ts` 的 `aliasSourceFor*`），
	 * 照样一步变成最终路径 —— 包里不必再写第二条移动。
	 */
	let finalMoves: BundleMove[] = [];
	if (mode === 'changes' && target === null && options.noMoves !== true) {
		const detected = detectMoves(anchorFiles ?? {}, inventory, deleted, picked, skip, previous);
		if (detected.moves.length > 0) {
			deleted = deleted.filter(item => !detected.removedFrom.has(item.path));
			picked = picked.filter(file => !detected.removedTo.has(file));
		}
		finalMoves = detected.moves;
	}

	/**
	 * **幽灵删除必须是累积的**（0.17，用户报告的"`live/implement` 删了又回来"）。
	 *
	 * 会有幽灵的原因：base 之后新增的路径不在起点清单里，删掉它只是"回到基准状态"，
	 * 按"起点清单 − 现在"永远算不出删除。旧代码靠"上一份状态（`previous`）里还有没有它"
	 * 临时补一笔，**只补一次**：那一份包一导，状态里的 `files` 就没它了，下一份累积包不再点名 ——
	 * 于是没应用中间那份包、直接应用最新包的机器（自动接收按源头只取最新的一份）
	 * 永远删不掉它。
	 *
	 * 现在记进状态（`state.bundle.ghosts`）并**每一份更新包都点名**，直到换基准
	 * （新的完整清单本来就不含它）或者这个路径又出现在仓库里（那时它是正常条目）。
	 * 起点清单里有的路径不走这里（上面的差集每份都会算）。
	 */
	let nextGhosts: Record<string, BundleGhost> = {};
	/**
	 * 合成起点上次处理（"应用前先把本机改动存成包"）**不带**幽灵删除：它的起点是"这份包送到的那一点"，
	 * 前面没有这些路径可删；带上只会让接收方多删一笔跟这一环无关的东西。
	 */
	const carriesGhosts = mode === 'changes' && target === null && !options.anchorOverride;
	if (carriesGhosts) {
		nextGhosts = { ...(state.bundle?.ghosts ?? {}) };
		// 又出现了 / 起点清单里本来就有：都不算幽灵（起点里的删除由上面的差集点名）
		for (const file of Object.keys(nextGhosts)) {
			if (inventory.files.has(file) || anchorFiles?.[file] || skip.has(file)) delete nextGhosts[file];
		}
		// 这一轮**新**"没了"的：上一份状态里有、现在没有、起点清单里也没有
		for (const [file, record] of Object.entries(previous)) {
			if (skip.has(file) || inventory.files.has(file) || anchorFiles?.[file]) continue;
			const hash = cachedHash(state, file, record);
			nextGhosts[file] = { size: record.size, mtime: record.mtime, ...(hash ? { hash } : {}) };
		}
		// 点名：已经点过的（起点差集 / 移动）不重复，本机现在还有的也不点
		const seenDeleted = new Set(deleted.map(item => item.path));
		const pickedSet = new Set(picked);
		for (const [file, record] of Object.entries(nextGhosts)) {
			if (seenDeleted.has(file) || pickedSet.has(file) || inventory.files.has(file)) continue;
			deleted.push({
				path: file,
				baseSize: record.size,
				baseMtime: record.mtime,
				...(record.hash ? { baseHash: record.hash } : {}),
			});
			seenDeleted.add(file);
		}
	}

	/**
	 * **强制装进包里的路径**（`forcePaths`）：正常更新包只装"相对起点变过的"，
	 * 但"让对面撤销误改"需要的是**我们这一版原样覆盖回去**，哪怕我们从来没动过它。
	 *
	 * 只在"从完整备份到最新"的更新包里生效：差分更新包的内容由两份完整备份决定，
	 * 强行塞一条会破坏"应用完正好等于终点"的确定性。
	 */
	if (mode === 'changes' && target === null) {
		for (const file of options.forcePaths ?? []) {
			if (skip.has(file) || !inventory.files.has(file) || picked.includes(file)) continue;
			picked.push(file);
			// 它本来在删除清单里（比如移动/改名留下的旧路径）就划掉：本次要的是"路径在"
			deleted = deleted.filter(item => item.path !== file);
		}
	}
	picked.sort();

	return {
		state, inventory, previous, anchor, start: start?.info ?? null, target, history,
		picked, deleted, moves: finalMoves, ghosts: nextGhosts, existing,
	};
}

/**
 * 已经导过这一份包"从 a 到 b"的包了吗：`changes/` 里有没有一份**同一个起点、同一个终点、
 * 同一份终点内容**的更新包（终点那份完整备份被重新导出过 → 内容校验值变了 → 不算同一份）。
 *
 * 靠"翻目录"而不是记在状态里的原因：状态文件每轮同步都要读写，能少一个字段就少一个；
 * 而包就在手边，条件完全可以从自身身上看出来。删掉那个包就能重新导一份。
 */
async function findExistingCheckpoint(
	options: ExportOptions,
	state: PluginState,
	anchor: BundleAnchor | null,
	target: BundleAnchor,
): Promise<string | null> {
	const dir = bundleDirForMode(options.outDir, 'changes');
	for (const item of await listFiles(dir)) {
		if (!item.name.toLowerCase().endsWith(BUNDLE_EXT)) continue;
		try {
			const header = (await readBundleInfo(path.join(dir, item.name))).header;
			if (header.mode !== 'changes' || header.lineage !== state.lineage) continue;
			if (header.baseGeneration !== (anchor?.generation ?? null)) continue;
			if (header.targetGeneration !== target.generation) continue;
			if ((header.stateId?.id ?? null) !== (target.stateId?.id ?? null)) continue;
			return item.name;
		} catch {
			// 读不出头部：不是我们的包，跳过
		}
	}
	return null;
}

/** 「导出预览」要看的东西：本次会装入哪些文件、点名删除哪些、估算大小 */
export interface BundleExportPreview {
	mode: BundleMode;
	fileCount: number;
	deletedCount: number;
	/** 识别出来的移动/改名（不占负载） */
	moves: BundleMove[];
	bytes: number;
	/** 会装进包里的文件（界面只列前若干个，其余报个数） */
	files: string[];
	/** 点名要删的文件（更新包才有意义） */
	deleted: string[];
	/** 更新包基于的那份完整备份是第几代；null ＝ 还没立过基准 */
	anchorGeneration: number | null;
	/** 那份完整备份的**基准校验值** —— 选起点依据的就是它（跟对方「更新记录」里那个一致） */
	anchorFingerprint: string | null;
	/** 那份完整备份的文件名（界面上一致号） */
	anchorName: string | null;
	/** 终点：null ＝ 最新（当前仓库）；有值 ＝ 送到那份完整备份那一刻（差分更新包） */
	targetGeneration: number | null;
	targetName: string | null;
	/** 这一份包"从 a 到 b"的包已经导过了（同名文件还在）：不会重复生成 */
	existing: string | null;
	/** 起点是确定下来的（本机当前使用的这一份完整备份 / 用户指定 / 合成的那一点） */
	start: ExportStartInfo | null;
	/**
	 * **该立新完整备份了**：这一份要搬的字节数已经超过阈值（见设置里的 `bundleSizeWarnLimit`）。
	 * 引擎把整句算好，界面直接显示；没超过或关掉了提醒时是 null。
	 */
	advice: string | null;
	/** 算不出来时的原因（例如"还没导过完整备份"）：预览照样打开，把原因写在界面上 */
	problem?: string;
}

/**
 * 只算不写：`sync-preview` 命令与「导出预览」窗口用它。
 *
 * 算不出来（最典型的是"更新包还没有基准"）时**不抛错** —— 预览的职责是把情况说清楚，
 * 而不是甩一条异常给调用方。
 */
export async function planBundleExport(options: ExportOptions): Promise<BundleExportPreview> {
	try {
		const work = await prepareBundle(options, options.mode);
		let bytes = 0;
		for (const file of work.picked) {
			bytes += work.target ? (work.target.files[file]?.size ?? 0) : (work.inventory.files.get(file)?.size ?? 0);
		}
		/**
		 * 幽灵删除里**已经点名过的**不算"本次的新变化"：这些包会继续跟着包走（累积清单），
		 * 但预览说的是"这次会变什么"。否则什么都没改时预览也会说"名点删除 N 个"。
		 */
		const carriedGhosts = new Set(Object.keys(work.state.bundle?.ghosts ?? {}));
		const freshDeleted = work.deleted.filter(item => !carriedGhosts.has(item.path));
		return {
			mode: options.mode,
			fileCount: work.picked.length,
			deletedCount: freshDeleted.length,
			moves: work.moves,
			bytes,
			files: work.picked,
			deleted: freshDeleted.map(item => item.path),
			anchorGeneration: work.anchor?.generation ?? null,
			anchorFingerprint: work.anchor?.hash ?? null,
			anchorName: work.anchor?.name ?? null,
			targetGeneration: work.target?.generation ?? null,
			targetName: work.target?.name ?? null,
			existing: work.existing,
			start: work.start,
			advice: baselineAdvice(
				options.mode,
				work.target !== null,
				options.settings.bundleSizeWarnLimit,
				bytes,
				work.anchor?.generation ?? null,
			),
		};
	} catch (error) {
		return {
			mode: options.mode,
			fileCount: 0,
			deletedCount: 0,
			moves: [],
			bytes: 0,
			files: [],
			deleted: [],
			anchorGeneration: null,
			anchorFingerprint: null,
			anchorName: null,
			targetGeneration: null,
			targetName: null,
			existing: null,
			start: null,
			advice: null,
			problem: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function exportBundle(options: ExportOptions): Promise<ExportOutcome> {
	const started = Date.now();
	const { mode } = options;
	const work = await prepareBundle(options, mode);
	const { state, inventory, previous, anchor, start, target, history, picked, deleted, moves, ghosts, existing } = work;
	/** 终点是一份完整备份（差分更新包）：内容取自那份包，结束时到达它的版本 */
	const checkpoint = target !== null;
	/**
	 * **本机什么都不推进**：差分更新包（内容不是我现在的仓库），以及"应用前先把本机改动存成包"
	 * 上次处理（`frozen`：内容是我现在的仓库，但这一环送到的那一点不是我导完之后使用的点）。
	 */
	const frozen = checkpoint || options.frozen === true;
	/**
	 * **这一刻整个仓库的内容校验值**（内容校验值，见 `sync/state-id.ts`）：
	 * 既写进包头部（接收方应用完对账用），也用来判"内容动没动"。
	 * - **差分更新包**：用它送到的那份包记着的编号（它不是我现在的仓库）；
	 * - **起点是合成的那种**（应用前存下的那一份版本）：照**目标版本**算（`landedPoint` ＝ 合成起点
	 *   ＋ 进包的文件 − 点名的删除），那些"不在仓库里"的版本用包条目里带的校验值（`stateIdHashes`）；
	 * - 其余：照现在的仓库算。
	 */
	const landedPoint = landedPointOf(mode, checkpoint, target, anchor, inventory, picked, deleted, moves);
	/**
	 * **上一份包里已经点过名的幽灵删除**：这些包不是"这一轮的新变化"。
	 *
	 * 累积清单得一直带着（否则跳过中间包的机器删不掉），但**不能因此每 5 分钟写一份一模一样的包** ——
	 * 判断"有没有变化"时把这些包从"变化"里排除；真有新变化时这些包照旧跟着进包。
	 */
	const carriedGhosts = new Set(Object.keys(state.bundle?.ghosts ?? {}));
	const freshDeleted = deleted.filter(item => !carriedGhosts.has(item.path));
	const stateIdInfo: StateIdInfo | null = checkpoint
		? (target?.stateId ?? null)
		: options.anchorOverride
			? await computeStateId({
				vaultRoot: options.vaultRoot,
				state,
				files: Object.entries(landedPoint),
				dirs: landedDirsOf(options.anchorOverride, landedPoint),
				...(options.stateIdHashes ? { hashes: options.stateIdHashes } : {}),
			})
			: await computeStateId({
				vaultRoot: options.vaultRoot,
				state,
				files: inventory.files,
				dirs: inventory.dirs,
			});
	/**
	 * **仓库自上次导出以来动过没有。**
	 *
	 * 判据是**内容**（内容校验值），不是"大小 + 修改时间"：文件被别的东西碰了一下
	 * （网盘同步、编辑器重写、`touch`）时，大小和修改时间会变、**内容一个字都没变** ——
	 * 用户的原话："导出完整备份本身根本不改变内容，不应该增加版本"。
	 * 拿记录判会为这种"没变的内容"白占一个版本号，两边的号又不一致。
	 * （状态里没有编号的旧状态文件退回按记录判，保守。）
	 */
	const moved = state.stateId
		? stateIdInfo !== null && stateIdInfo.id !== state.stateId.id
		: hasLocalChanges(state, inventory);
	/**
	 * **手里的包就是这个分支的账本**：同一份完整备份报过的最小号 —— 状态里那个号被旧版本撑大了就照它改回来。
	 */
	const smallestForPoint = await smallestGenerationOf(options.outDir, state.lineage, state.bundle?.fullHash ?? null);
	/**
	 * **本机当前使用的这一份完整备份只有一个版本号** —— 状态里那个号可能已经被旧版本撑大了，先照手里的包改回来。
	 *
	 * 会撑大（用户报告的）的原因：他那边把「更新包从哪个状态开始」钉在第 39 版（对面还在 39），
	 * 于是**每次自动导出都重新导出一遍同一份内容**，而更新包是无条件 `+1` 的 ——
	 * 39→48 / 39→49 / 39→50 三份包内容校验值一模一样、版本号却一路涨，
	 * 对面应用完永远不一致（"内容没变代数就不应该变，但实际每次导出包就多一代"）。
	 *
	 * **只改 `fullGeneration`（基准那一代），绝不动 `state.generation`（内容是第几版）**：
	 * 0.14 起这两件事是分开的 —— 更新包不推进基准，所以"本机当前使用的完整备份是第 1 版"与
	 * "我这边的内容已经是第 40 版"完全可以同时成立。照旧代码把 `state.generation` 也拉回
	 * 第 1 版，就等于把内容版本号改小了（实测会立即把两边的号搞乱）。
	 */
	if (!frozen && state.bundle?.fullHash) {
		const known = smallestForPoint;
		const mineBase = state.bundle.fullGeneration ?? state.generation;
		if (known !== null && known < mineBase) {
			options.log.debug(
				`基准版本号改回第 ${known} 版：手里有包报过同一份完整备份（状态里记的是第 ${mineBase} 版；`
				+ '同一份东西只能有一个号，见 export.ts 里那段）',
			);
			state.bundle.fullGeneration = known;
			// 高水位也跟着回到真号（它只会被抬高，所以这里只能"不低过已知的真号"）——
			// 旧版本留下的错号不该继续占着号段
			raiseGeneration(state, known);
		}
		/**
		 * **内容的号同理，但要拿"内容自己"的校验值去对账**（`landedPoint` ＝ 这一刻我这边的清单）。
		 *
		 * 0.14 起"基准的号"与"内容的号"是两回事（更新包不推进基准，"基准第 1 版、内容第 40 版"
		 * 完全正常），所以**不能拿基准那份完整备份的号来顶内容** —— 那会把内容版本号改小。
		 * 该做的是：手里有包报过**同一个目标版本清单**（`targetBaselineHash`）时报的是几代，
		 * 取最小的那个 —— 旧版本"导出更新包无条件 +1"留下的虚高号靠这一步归位
		 * （用户报过："内容没变代数就不应该变，但实际每次导出包就多一代"）。
		 */
		const knownContent = await smallestGenerationOf(
			options.outDir,
			state.lineage,
			listingHashOfFiles(landedPoint),
		);
		if (knownContent !== null && knownContent < state.generation) {
			options.log.debug(
				`内容的版本号改回第 ${knownContent} 版：手里有包报过同一份内容（状态里记的是第 ${state.generation} 版）`,
			);
			state.generation = knownContent;
			raiseGeneration(state, knownContent);
		}
	}
	/**
	 * **新内容从第几号往后发**：手里的高水位 ＋ 当前这一代 ＋ **起点那份完整备份报的号**。
	 *
	 * 三样都要看：
	 * - 高水位：这个分支里发过的最大号（回退不会把它拉低，见 `sync/state.ts` 的 `maxGeneration`）；
	 * - `state.generation`：我这边的内容走到第几版；
	 * - **`anchor.generation`**：起点那份完整备份的号 —— 我应用过一份更老的完整备份
	 *   （内容版本往回走了）之后再导出时，新号仍然从高水位往后发，不会撞历史上用过的号。
	 */
	const highWater = Math.max(
		state.maxGeneration ?? 0,
		state.generation,
		anchor?.generation ?? 0,
		options.generationFloor ?? 0,
	);
	/**
	 * 这一份包结束时到达的版本：
	 * - 差分更新包（终点是某份完整备份）＝**那份完整备份记着的那一代**（内容到它为止）；
	 * - 合成的起点（"应用前存的改动"那份内容）＝**它送到的那一点 + 1**（不低于高水位）；
	 * - **仓库自上次导出以来没动过 → 沿用当前这一代**：内容与上次打包时一模一样，
	 *   它就是同一版内容，一代都不该多占（完整备份如此，**更新包同样如此** ——
	 *   把起点钉在老状态上时，每次自动导出都会重新导出同一份内容，见上面 `moved` 那段）。
	 *   回退之后**什么都不改**就导出时也走这一项：那一份变成的是你已经站着的那个老点，
	 *   号就是那个老点的号（"把大家带回第 39 版"），不是新占一个号；
	 * - 其余（仓库动过）＝ **高水位 + 1**：正常情况它就是"当前代 + 1"；
	 *   **回退（应用过更老的完整备份）之后再导出**时它保证不撞历史上用过的号 ——
	 *   用户报过的那一幕（"这样会搞乱更新顺序产生分支"）就是这样产生的。
	 */
	const targetGeneration = checkpoint
		? (target?.generation ?? highWater + 1)
		: options.anchorOverride
			? Math.max(highWater, anchor?.generation ?? state.generation) + 1
			: (!moved ? state.generation : highWater + 1);
	/** 报告里那段"从第几代 · 状态 · 到第几代"（完整备份没有基准） */
	const anchorReport: ExportAnchor | null = mode === 'changes' && anchor
		? {
			generation: anchor.generation,
			hash: anchor.hash,
			file: anchor.file || null,
			name: anchor.name,
			stateId: anchor.stateId?.id ?? null,
			checkpoint,
			targetGeneration,
			targetHash: checkpoint ? (target?.hash ?? null) : null,
			// 起点是确定下来的（本机当前使用的这一份完整备份时，界面要写清"这一份是从它算起的"）
			...(start ? { start } : {}),
		}
		: null;

	/** 没写包的那几种情况共用一份结果（省得每处抄一遍字段） */
	const emptyOutcome = (reason: string): ExportOutcome => ({
		file: null,
		reason,
		entryCount: 0,
		deletedCount: 0,
		moveCount: 0,
		dirCount: 0,
		emptyDirCount: 0,
		payloadBytes: 0,
		durationMs: Date.now() - started,
		header: null,
		parentBundleId: state.lastExportedBundleId,
		cumulative: true,
		anchor: anchorReport,
		fileBytes: 0,
		superseded: [],
		retired: [],
		keptChanges: [],
		advice: null,
	});

	if (mode === 'changes' && existing) {
		// 差分更新包的内容由**两份完整备份**决定，重新导出只会写出一模一样的文件 —— 直说，别写
		options.log.debug(`更新包：第 ${anchor?.generation} → ${target?.generation} 代的差分更新包已经导过了（${existing}）`);
		return emptyOutcome(
			`这一份「第 ${anchor?.generation} → ${target?.generation} 代」的差分更新包已经导过了（${existing}），`
			+ '内容一模一样，没有重复生成；删掉那个包就能重新导出',
		);
	}

	if (mode === 'changes' && picked.length === 0 && freshDeleted.length === 0 && moves.length === 0) {
		options.log.debug('更新包：起点与终点之间没有任何变化');
		return emptyOutcome(checkpoint
			? `第 ${anchor?.generation} 版与第 ${target?.generation} 版之间没有任何变化，不需要导出`
			: `自第 ${anchor?.generation ?? '?'} 版完整备份以来没有任何变化，不需要导出`);
	}

	/**
	 * 差分更新包（终点不是"最新"）：每个文件的内容**取终点那一刻的**，不是当前仓库的 ——
	 * 读一次终点那份包的头部拿到负载起点，再按条目的 offset 取（0.14 起终点只可能是完整备份）。
	 */
	let checkpointInfo: BundleInfo | null = null;
	const checkpointSources = new Map<string, { file: string; offset: number; size: number; mtime: number; hash?: string }>();
	if (checkpoint && target) {
		checkpointInfo = await readBundleInfo(target.file);
		for (const entry of checkpointInfo.header.entries) {
			checkpointSources.set(entry.path, {
				file: target.file,
				offset: checkpointInfo.payloadOffset + entry.offset,
				size: entry.size,
				mtime: entry.mtime,
				...(entry.hash ? { hash: entry.hash } : {}),
			});
		}
	}

	// ------------------------------------------------------ 组装源文件清单
	// 中间版本记录：只留还在仓库里的文件；导出时把它带进包，导完再把这一版的 base 记进去
	const nextHistory: Record<string, FileRecord[]> = {};
	for (const [file, records] of Object.entries(history)) {
		if (inventory.files.has(file)) nextHistory[file] = records;
	}

	const sources: BundleSource[] = [];
	/** 进度的分母：**要打进包里的文件数**；分子是"已经打进去几个"，从 0 数到它 */
	const progressTotal = picked.length;
	// 开始执行先报一次 0，并**强制让一帧**：数字得真的从 0 开始显示。
	// DOM 写进去要等浏览器拿到渲染机会才画得出来，不让这一帧就会被后面的循环挤掉。
	options.onProgress?.(0, progressTotal, picked[0] ?? '');
	await yieldToUi();
	let lastYieldAt = Date.now();
	for (const file of picked) {
		// 这一步（算校验值）不报进度：数字只处理"打进包里几个文件"，见 writeBundle 那边的回调。
		// 循环本身是纯 CPU 的（命中缓存时一个 I/O 都没有），按时间让一帧，界面别僵住。
		lastYieldAt = await yieldIfDue(lastYieldAt);

		// base：**仍使用起点那份完整备份的接收方**手里就是这一版（新模型下只有这一种）。
		// 至于它仍使用我发过的某一版 —— 由 `history` 判断（见 apply.ts 的 matchesHistory）。
		const base = anchor?.files[file];
		const baseHash = base ? cachedHash(state, file, base) : null;
		// 中间版本：更早的那些（跳过包的人停在其中一个）
		const carried = nextHistory[file] ?? [];
		const baseFields = {
			...(mode === 'changes' && base ? { baseSize: base.size, baseMtime: base.mtime } : {}),
			...(mode === 'changes' && baseHash ? { baseHash } : {}),
			...(mode === 'changes' && carried.length > 0 ? { history: carried.map(item => ({ ...item })) } : {}),
		};

		if (checkpoint) {
			const where = checkpointSources.get(file);
			if (!where) continue;
			sources.push({
				path: file,
				// 内容不从仓库读：a→b 的包里装的是 **b 那一刻**的字节
				abs: '',
				from: { file: where.file, offset: where.offset },
				size: where.size,
				mtime: where.mtime,
				...(where.hash ? { hash: where.hash } : {}),
				...baseFields,
			});
			continue;
		}

		const record = inventory.files.get(file);
		if (!record) continue;
		const hash = await fingerprint(options.vaultRoot, state, file, record, true);
		sources.push({
			path: file,
			abs: toNative(options.vaultRoot, file),
			size: record.size,
			mtime: record.mtime,
			...(hash ? { hash } : {}),
			...baseFields,
		});

		// **上一次发出的版本**：记进中间版本，下一个包把它带上。
		//
		// 带的是 `previous`（我上次导出 / 应用时的内容），**不是 `base`**：
		// 起点那一版人人都知道（它就在那份完整备份里），记它没有意义；
		// 要依据的是"对方手里这一版是我发出去的中间某一版"——新模型下这是常态
		// （他应用过我从同一份完整备份导出的上一份更新包），见 `apply.ts` 的 `matchesHistory`。
		const sent = previous[file];
		if (mode === 'changes' && sent && !carried.some(item => sameRecord(item, sent, DEFAULT_MTIME_TOLERANCE_MS))) {
			const grown = [...carried, { ...sent }];
			nextHistory[file] = grown.length > HISTORY_LIMIT ? grown.slice(grown.length - HISTORY_LIMIT) : grown;
		}
	}

	const now = Date.now();
	const bundleId = randomUUID();
	/** 哪些目录"有文件"（它们的上级目录都算）：差分更新包按终点那份包的清单算 */
	const covered = dirsContainingPaths(checkpoint ? Object.keys(target?.files ?? {}) : [...inventory.files.keys()]);
	// 空目录：有文件的目录会随文件写入被顺带建出来，**空文件夹不记就永远传不过去**。
	// 差分更新包用的是**终点那份包记着的**空文件夹清单（它那一刻的内容），不是当前仓库的
	const emptyDirs = checkpoint
		? [...(target?.emptyDirs ?? [])].sort()
		: [...inventory.dirs].filter(dir => !covered.has(dir)).sort();

	/**
	 * 这一份包的**基准校验值**（见 `bundle/baseline.ts`）—— **导出前**那一刻本机的基准：
	 * - 导完整备份：包自己就是一份新基准，校验值由它自己的清单算出来（接收方也能重算，不信任头部）；
	 * - 导更新包：带上"我基于的**那一个基准**"的校验值 —— 对方**必须仍使用这点**才收得下
	 *   （我手里只有变过的那部分，算不出别人使用的点在哪儿）。
	 *   指定了老起点时带的就是老那份的校验值：仍使用那份的接收方一比正好是 `match`。
	 *   旧状态文件 / 旧包没有这个令牌就留空 → 对方判成"说不清"，界面会说明。
	 */
	const freshBaseline = listingHashOfFiles(landedPoint);
	const baselineHash = mode === 'full' ? freshBaseline : (anchor?.hash ?? null);

	/**
	 * **不准悄悄另立一个基准**（0.18.1，用户拍板："必须保证同步性和安全性"）。
	 *
	 * 拦的是这一种：本机用的基准是**别人给的**（应用差分更新包之后 `fullFile` 是空的），
	 * 而现在这份仓库算出来的校验值和它不一样 —— 这时导完整备份会把本机的基准**换掉**，
	 * 对面之后按老基准发来的包全被判「基准不一致」；而本机又拿不出对面那份完整备份、
	 * 连"从老基准出发的差分更新包"都做不出来。两边就再也凑不回去了。
	 *
	 * 出口是两条，都不绕弯：
	 * 1. 拿到对面那份完整备份（复制进 `full/`，再「以这一份为基准…」应用一遍）—— 之后两边一致；
	 * 2. 先导**更新包**（它不动基准）：把改动交给对面，基准的问题另行解决。
	 *
	 * 不拦的情况：`fullFile` 有值（这份基准是本机导的/本机应用过它的完整备份）——
	 * 那种情况"换基准"是本机的正当动作，对面靠差分更新包跟上来（`bundle/rebaseline.ts`）。
	 */
	if (mode === 'full' && state.bundle?.fullHash && !state.bundle.fullFile && freshBaseline !== state.bundle.fullHash) {
		const generation = state.bundle.fullGeneration ?? state.generation;
		throw new Error(
			`本机现在用的基准是第 ${generation} 版（${state.bundle.fullHash}），但本机没有它的包文件；`
			+ `拿现在这份仓库算出来的校验值是 ${freshBaseline} —— 现在导完整备份等于悄悄换成另一个基准，`
			+ '对面之后按老基准发来的包都会被判「基准不一致」，而本机又做不出从老基准出发的差分更新包。'
			+ '两条路：① 把对面那份完整备份复制进同步包文件夹的 full/，再在「管理同步包」里选它点「以这一份为基准…」；'
			+ '② 先导更新包（它不动基准）。',
		);
	}

	/**
	 * **内容校验值**：这一刻整个仓库长什么样的短校验值（见 `sync/state-id.ts`）。
	 *
	 * 写进包头部 → 接收方应用完算一个自己的跟它比：相同就是"两边文件内容一致"。
	 * 版本号做不到这件事（它只说内容走到第几版），用户提的
	 * "需要一个编号让用户能确定当前文件状态"就是这个。
	 *
	 * （真正算它的是函数开头那段 —— 它还要用来判"内容动没动"。这里只是说明它是什么。）
	 */
	/** 我自己的内容校验值：不推进本机时不算（那不是我现在的仓库该报的数） */
	const ownStateId = frozen ? null : stateIdInfo;

	/**
	 * 文件名：**一眼能看出这是哪种包、从第几代到第几代、变成哪个状态**。
	 *
	 * ```
	 * 我的笔记-完整-36代-状态3f9a2c1d4e5f6a7b-e34cc7.lsave
	 * 我的笔记-更新-32代到37代-状态3f9a2c1d4e5f6a7b-5f4807.lsave
	 * ```
	 *
	 * 改成这样的原因：原来的 `xxx-full-20261005-191243-1d15cf.lsave` 只有"哪种包 + 什么时候"，
	 * 文件夹里累积了几个之后根本识别不出谁是谁 —— 得逐个点开看报告才知道它接的是哪一代
	 * （用户提的："包起名太费解"）。现在：
	 * - **完整 / 更新**：中文，不用再猜 full / changes；
	 * - **第几代到第几代**：完整备份写它立的基准版本；更新包写「起点代到终点代」——
	 *   终点就是接收方应用完到达的版本（差分更新包的终点是它送到的那一刻）；
	 * - **目标状态**：包头部记的那个内容校验值（见 `sync/state-id.ts`）＝ **接收方应用完
	 *   应该对应哪个状态**。版本号说不出"这是哪一份完整备份"，内容校验值才识别得出是不是同一份东西；
	 *   不一致时打开列表一看便知（列表里每行也写着同一个编号）。
	 *
	 * **时间戳去掉了**（用户提的："状态后面那一长串数字没用"）：文件名里本来就只有"什么时候导的"
	 * 这一项信息，而列表里每一行都有修改时间、更新记录里也写着；15 位数字反而把名字撑长。
	 * **同秒连导两个靠末尾那 6 位包 ID**（随机，不会撞）—— 这个名字只是给人看的，
	 * 识别同步包一律读头部，改它不影响任何判断逻辑。
	 */
	const generationLabel = mode === 'full'
		? `${targetGeneration}代`
		: `${anchor?.generation ?? '?'}代到${targetGeneration}代`;
	const stateLabel = stateIdInfo?.id ? `状态${stateIdInfo.id}` : '状态未记';
	const file = path.join(
		bundleDirForMode(options.outDir, mode),
		`${safeName(options.vaultName)}-${mode === 'full' ? '完整' : '更新'}-${generationLabel}`
		+ `-${stateLabel}-${bundleId.slice(0, 6)}${BUNDLE_EXT}`,
	);

	const { header } = await writeBundle(
		file,
		{
			format: BUNDLE_FORMAT,
			version: BUNDLE_VERSION,
			bundleId,
			parentBundleId: state.lastExportedBundleId,
			created: now,
			mode,
			vault: options.vaultName,
			lineage: state.lineage,
			source: copyRef(state),
			// 完整备份免校验（baseGeneration 为 null）。
			// 更新包的起点完整备份：接收方只要**应用过那一份**
			// （也就是版本 ≥ 基准版本）就能收，不必逐个按顺序应用。
			// 这个值取的是**这次实际用的起点**（可能在设置里指定了旧的设置），不是"我最新的一份"。
			baseGeneration: mode === 'changes' ? (anchor?.generation ?? state.generation) : null,
			targetGeneration,
			...(baselineHash ? { baselineHash } : {}),
			// 起点是不是**真的一份完整备份**（见 `BundleHeader.baseFullBundle`）：
			// 只有"本机当前使用的这一份包 / 用户在下拉里指的那一份包"才算（磁盘上有它的包、是个真点）；
			// "应用前先把本机改动存成包"那一趟的起点是合成出来的（对方那份包送到的那一点），不算
			...(mode === 'changes' && !options.anchorOverride && anchor?.hash ? { baseFullBundle: true } : {}),
			// 这个包**送到**哪个状态（＝接收方应用完该有的内容）。
			// 差分更新包：终点那份完整备份的校验值（`targetFullBundle` 告诉接收方"变成的是一份真基准"）；
			// 普通更新包：目标版本的清单校验值（`landedPoint`——它不是基准，只是一个状态）。
			// 接收方拿它做两件事：识别出"这包要送到的地方正好就是本机当前的这个版本"（无需变更），
			// 以及"算一遍目标版本"那条放行判据（见 `apply.ts` 的 `checkAncestor`）。
			...(checkpoint
				? (target?.hash ? { targetBaselineHash: target.hash, targetFullBundle: true } : {})
				: { targetBaselineHash: freshBaseline }),
			...(stateIdInfo ? { stateId: stateIdInfo } : {}),
			deleted,
			emptyDirs,
			...(moves.length > 0 ? { moves } : {}),
		},
		sources,
		// 每打包完一个文件，数字 +1（0 → 文件数，数值范围是 0 到文件数）
		(written, _total, writtenPath) => options.onProgress?.(written, progressTotal, writtenPath),
	);

	/**
	 * **该立新完整备份了** 的提醒：这一份要搬多少字节自己是知道的（`payloadBytes`）——
	 * 超过阈值就把整句算好交给界面（导出预览、导出结果、自动导出的状态栏都用它）。
	 */
	const advice = baselineAdvice(
		mode,
		checkpoint,
		options.settings.bundleSizeWarnLimit,
		header.payloadBytes,
		anchor?.generation ?? null,
	);

	/**
	 * 包写成功了才推进版本与基准。
	 *
	 * **不推进本机（`frozen`）的两趟**：差分更新包（它代表的不是我现在的仓库 —— 内容是 b 那一刻的），
	 * 以及"应用前先把本机改动存成包"上次处理（存完还要去应用对方的包，目标版本由那份包决定）。
	 * 这两趟都是：版本不动、基准不动、内容校验值不动、欠对方的那笔回传也不结清。
	 */
	if (!frozen) {
		/**
		 * **点只在完整备份上动**（0.14 的硬规矩，见 `docs/reference_docs/technical_solution_docs/只有完整备份才算基准-实施计划.md`）：
		 * 更新包**不产生新点** —— 导完它，我照样仍使用起点那份完整备份，
		 * 下一份包还是从那份完整备份往外算（所以它是累积的：想整理就导一份新完整备份）。
		 *
		 * 内容那一半照旧每次都前进：`files`（两边都见过的那份内容）、`history`（我发过哪几版）、
		 * `dirs`、版本号与内容校验值 —— 只有"本机当前使用的这一份完整备份"这几样不跟着更新包走。
		 *
		 * 不能像链条时代那样"导出更新包也把点往前推"的原因：那样点就不再是完整备份，
		 * 又会冒出一批没有包文件的"中间点"，正是这次要删除的东西。
		 *
		 * 导完整备份 ＝ 重新立一个点：中间版本记录一起清零
		 * （这正是"包会越滚越大"的节制阀，所以完整备份不是可有可无的）。
		 */
		const keepBase = mode === 'full' ? null : state.bundle;
		state.bundle = {
			lastExport: now,
			files: landedPoint,
			fullFiles: keepBase?.fullFiles ?? landedPoint,
			fullGeneration: keepBase?.fullGeneration ?? targetGeneration,
			fullHash: keepBase?.fullHash ?? freshBaseline,
			// 界面上要能说清"我用哪一份完整备份上"；更新包不是完整备份，不能拿它顶名字
			fullFile: mode === 'full' ? path.basename(file) : (keepBase?.fullFile ?? null),
			history: mode === 'full' ? {} : nextHistory,
			// 目录基准：接收方靠它识别出"这个空目录是对方删了"（基准里有、包里没有）还是"我独有的"（一律保留）
			dirs: [...inventory.dirs],
			/**
			 * 累积删除清单（0.17，见 `prepareBundle` 里那段）：**换基准就清空**
			 * （新的完整清单本来就不含它们）；差分更新包与本机无关，原样留着。
			 */
			ghosts: checkpoint ? { ...(keepBase?.ghosts ?? {}) } : (mode === 'full' ? {} : ghosts),
		};
		state.generation = targetGeneration;
		// 该发的都发出去了：欠对方的那笔回传结清（见 state.pendingReturn）
		state.pendingReturn = null;
		// 我现在的内容校验值（更新记录顶部与每条都显示它；对方应用完会算一个跟它比）
		if (ownStateId) state.stateId = { ...ownStateId, at: now };
	}
	/**
	 * **高水位只增不减**：刚发出去的号（以及起点报的号）都记进来 —— 下一次"新内容"从它 +1 发。
	 * `frozen` 那两趟（差分更新包 / 应用前存下的改动）也记：号确实发出去了，别人手里就有了这一份。
	 */
	raiseGeneration(state, targetGeneration, anchor?.generation);
	state.lastExportedBundleId = bundleId;
	pruneHashes(state, new Set(inventory.files.keys()));
	// 记一笔"我导出过什么"（界面上的「更新记录」）—— 只在包写成功、状态要写入磁盘时才记
	const logEntry: BundleLogEntry = {
		at: now,
		direction: 'export',
		mode,
		bundleId,
		file: path.basename(file),
		// 记录里记的是**这个包从哪一代到哪一代**（指定了起点 / 终点时就是指定的那两代）——
		// 界面上"第 N → M 代"那行要跟包头部一致
		base: mode === 'changes' ? (anchor?.generation ?? null) : null,
		target: targetGeneration,
		entries: sources.length,
		deleted: deleted.length,
		...(moves.length > 0 ? { moves: moves.length } : {}),
		...(frozen ? { checkpoint: true } : {}),
		...(options.logNote ? { note: options.logNote } : {}),
	};
	// 差分更新包记的是**终点那一刻**的内容校验值（接收方应用完对的就是它），不是我当前的
	if (stateIdInfo) logEntry.stateId = stateIdInfo.id;
	appendBundleLog(state, logEntry);
	await saveState(options.stateFile, state);

	// 旧的更新包该退休了 —— 但必须**等新包写成功、状态也写入磁盘之后**再动它们：
	// 旧包是"目前唯一的改动备份"，新包还没写入就先把旧的删了，导出一旦失败就什么都不剩。
	// 一律清理（以前是个设置项）：更新包是累积的，旧包留着纯占地、还让人以为漏应用了；
	// 没删掉的那些会在报告里如实说明理由（别的分支 / 版本不比新包小）
	/**
	 * 本机**已经应用过**的包：bundleId → 那份包送到的版本（`bundleLog` 里的 apply 记录）。
	 *
	 * 对面包被应用过一次，它那一半改动就已经在本机状态里了；再加上"内容被这次导出完全覆盖"
	 * 与对面的 `peer` 记录两道闸，下一份导出成功之后它才算过时的包 —— 见
	 * `removeSupersededChanges` 里"两边都清"上一部分。
	 */
	const applied = new Map<string, number>(
		(state.bundleLog ?? [])
			.filter(entry => entry.direction === 'apply' && entry.bundleId)
			.map(entry => [entry.bundleId, entry.target ?? 0]),
	);
	const prune = await removeSupersededChanges(options, header, file, state.generation, applied);
	const superseded = prune.removed;

	options.log.debug(
		`导出${mode === 'full' ? '完整' : (checkpoint ? '差量' : '更新')}包：${file}（${sources.length} 个文件，${header.payloadBytes} 字节`
		+ `${anchorReport
			? `，第 ${anchorReport.generation} → ${checkpoint ? anchorReport.targetGeneration : '最新'} 代`
			: ''}）`
		+ (superseded.length > 0
			? `；同时清掉 ${superseded.length} 个过时的更新包（${(prune.details ?? [])
				.map(item => `${item.name}：${item.why}`).join('；')}）`
			: '')
		+ (prune.kept.length > 0 ? `；changes 里还有 ${prune.kept.length} 个更新包没动（${prune.kept.map(item => item.why).join('、')}）` : ''),
	);

	return {
		file,
		entryCount: sources.length,
		deletedCount: deleted.length,
		moveCount: moves.length,
		fileBytes: (await statFile(file))?.size ?? header.payloadBytes,
		// 包里的目录 = 记着的空文件夹 ＋ 有文件那些目录（这些包由文件写入顺带建出来）
		dirCount: covered.size + emptyDirs.length,
		emptyDirCount: emptyDirs.length,
		payloadBytes: header.payloadBytes,
		durationMs: Date.now() - started,
		header,
		parentBundleId: state.lastExportedBundleId,
		cumulative: mode === 'changes',
		anchor: anchorReport,
		superseded,
		retired: prune.retired,
		keptChanges: prune.kept,
		advice,
	};
}

/**
 * **这一份包送到的那一个基准**（清单）＝ 接收方应用完更新到的那一点，也是我自己**这次导完**
 * 更新到的那一点。
 *
 * 算法必须与接收方**一模一样**：起点那份清单 ＋ 这次进包的文件（用扫描到的记录）
 * − 这次点名的删除。**不能直接拿"当前仓库的清单"顶替** —— 2 秒容差之内的修改时间漂移
 * 在这边算作"没变"（于是没进包），接收方那边当然也保持原样；两边算出来的必须还是同一个点，
 * 否则下一个包会凭空报"基准不一致"。
 */
function landedPointOf(
	mode: BundleMode,
	checkpoint: boolean,
	target: BundleAnchor | null,
	anchor: BundleAnchor | null,
	inventory: Inventory,
	picked: string[],
	deleted: BundleDeletedEntry[],
	moves: BundleMove[],
): Record<string, FileRecord> {
	if (checkpoint) return { ...(target?.files ?? {}) };
	if (mode === 'full') return { ...Object.fromEntries(inventory.files) };
	const point: Record<string, FileRecord> = { ...(anchor?.files ?? {}) };
	// 移动/改名：先把起点清单里的旧路径换成新路径，再叠条目与删除
	for (const move of moves) {
		if (move.kind === 'file') {
			const record = point[move.from];
			if (record) {
				delete point[move.from];
				point[move.to] = record;
			}
			continue;
		}
		const fromPrefix = `${move.from}/`;
		const toPrefix = `${move.to}/`;
		for (const file of Object.keys(point)) {
			if (!file.startsWith(fromPrefix)) continue;
			const record = point[file];
			delete point[file];
			if (record) point[toPrefix + file.slice(fromPrefix.length)] = record;
		}
	}
	for (const file of picked) {
		const record = inventory.files.get(file);
		if (record) point[file] = { size: record.size, mtime: record.mtime };
	}
	for (const item of deleted) delete point[item.path];
	return point;
}

/**
 * **同一份内容，手里的包报的是第几代**（取最小的那个）；说不出就是 `null`。
 *
 * 用在哪：`exportBundle` 开头那段"版本号被撑大了就改回来"。判据是**内容本身**：
 * - **完整备份**：它自己就是那一刻的内容，`hash` 是它自己清单的校验值 → 比 `pointHash` 就行；
 * - **更新包**：头部写着"我变成哪一点"（`targetBaselineHash`）与那一代 → 同一个目标版本就是同一份内容。
 *
 * 只处理**同一条分支**的包（别的机器导的不算账）；读不出头部的一律跳过（不是我们的包 / 传坏了）。
 * 包目录里通常只有几份（清理规则会把同一份起点的旧包去掉），所以这一步就是读几个文件的尾部，不慢。
 *
 * （"新内容发第几号"是另一件事，看 `maxGeneration` 那条高水位 —— 别混在一起：
 *   乱塞外部包的数字会让本机的号虚高，把"比我新的包不会被删除"这条校验失效。）
 */
async function smallestGenerationOf(outDir: string, lineage: string, pointHash: string | null): Promise<number | null> {
	if (pointHash === null) return null;
	const found: number[] = [];
	for (const anchor of await listFullAnchors(outDir, lineage)) {
		if (anchor.hash === pointHash) found.push(anchor.generation);
	}
	const dir = bundleDirForMode(outDir, 'changes');
	for (const item of await listFiles(dir)) {
		if (!item.name.toLowerCase().endsWith(BUNDLE_EXT)) continue;
		try {
			const header = (await readBundleInfo(path.join(dir, item.name))).header;
			if (header.lineage !== lineage) continue;
			if (header.targetBaselineHash !== pointHash) continue;
			found.push(header.targetGeneration);
		} catch {
			// 读不出头部的（不是我们的包 / 传坏了）不参与记账
		}
	}
	return found.length > 0 ? Math.min(...found) : null;
}

/**
 * **"我马上要变成的那一点"** —— 手头这份包送到的地方（严格同步存包时的起点）。
 *
 * 不是"我现在当前使用的这个版本"的原因：
 * - **完整备份**：它自己的清单就是那个点；
 * - **更新包**：我应用前**手里内容的内容**（`ApplyPlan.contentBefore` 那份快照）
 *   ＋ 它的条目 − 它点名的删除（对方头部 `targetBaselineHash` 报的就是它，
 *   见 `apply.ts` 的 `nextFullFiles`）。**不能拿"本机当前使用的那份完整备份"顶替** ——
 *   更新包不推进基准，那一份会比我的内容旧：早先几份更新包带来的文件全成了"我改过的"，
 *   存出来的包把对方自己的改动又回敬一遍（用户报过：对面明明跟上一代一字不差，
 *   应用时却导出一份「88 → 89 代」的"我的改动"包）。
 *
 * 拿它当起点存出来的就是「**新点 → 新点 ＋ 我的东西**」：我自己应用它＝在新点上把东西加回来，
 * 发给对方（他导出那个包之后正用同一个新点上）应用＝同理。
 * 用"我自己的点"当起点会漏东西：我这一点上有、对方那份里没有的文件（我本地没动过它）
 * 相对我自己的点**算不出任何改动**，存出来是个空包，而严格同步照样把它换走（实际出现过）。
 */
export function landedAnchorOf(
	header: BundleHeader,
	/** 应用**之前**我这边内容的内容（`ApplyPlan.contentBefore` 那份快照，不是现读的状态） */
	contentBefore: Record<string, FileRecord>,
): BundleAnchor {
	const files: Record<string, FileRecord> = header.mode === 'full'
		? Object.fromEntries(header.entries.map(entry => [entry.path, { size: entry.size, mtime: entry.mtime }]))
		: { ...contentBefore };
	if (header.mode !== 'full') {
		for (const entry of header.entries) files[entry.path] = { size: entry.size, mtime: entry.mtime };
		for (const item of header.deleted) delete files[item.path];
	}
	return {
		generation: header.targetGeneration,
		hash: header.mode === 'full' ? baselineOfFullBundle(header.entries) : listingHashOfFiles(files),
		files,
		emptyDirs: [...(header.emptyDirs ?? [])],
		name: '（这份包送到的那一点）',
		file: '',
		// 对方那份包记的内容校验值就是这个点该有的编号（旧包没记 → null，界面不写这一句）
		stateId: header.stateId ?? null,
		mtime: 0,
	};
}

/**
 * **合成起点的那一份**送到的那一点上有哪些目录（算内容校验值用）。
 *
 * 两份来源：合成起点自带的空目录（对方那份包记着的"我有这些空文件夹"）＋ 目标版本上文件的上级目录。
 * 与接收方应用完自己扫出来的那份一致（根目录不算一条 —— 扫描出来的目录清单里也没有它）。
 */
function landedDirsOf(anchor: BundleAnchor, landedPoint: Record<string, FileRecord>): string[] {
	const dirs = new Set<string>(anchor.emptyDirs ?? []);
	for (const file of Object.keys(landedPoint)) {
		const dir = dirnameRel(file);
		if (dir) dirs.add(dir);
	}
	return [...dirs].sort();
}

/**
 * **应用别人的包之前，先把"我这边的东西"存成一个包**（用户要的："本地最新更新保存为一个更新包"）。
 *
 * 严格同步会覆盖我改过的文件、把我多出来的文件移走 —— 那些东西只躺在回收目录里就是散的，
 * 存成一个包才识别得出是一整套，也才搬得走。**起点＝那份包送到的那一点**（`landedAnchorOf`），
 * 所以这一环谁都能用：自己应用＝在新点上把东西加回来，发给对方＝他用同一点上应用也一样。
 *
 * `frozen`：存完**不推进本机状态** —— 我接下来要去使用的是对方那一点。
 * 返回 `file: null` ＝ 我这边跟那个点没有任何差别，没什么可存的（不是失败）。
 */
export async function parkLocalChangesFor(
	options: ExportOptions,
	/** 这次要应用的那份包（计划里的头部）与"应用前我这边内容的内容" */
	incoming: { header: BundleHeader; contentBefore: Record<string, FileRecord> },
): Promise<ExportOutcome> {
	const landed = landedAnchorOf(incoming.header, incoming.contentBefore);
	/**
	 * 被对方那份包覆盖的路径上，目标版本是**对方那一版**（我仓库里还是改动前的旧版本）——
	 * 那些版本的校验值就在包条目里带着，交给导出那头算编号用（见 `ExportOptions.stateIdHashes`）。
	 */
	const hashes = new Map<string, string>();
	for (const entry of incoming.header.entries) {
		if (entry.hash) hashes.set(entry.path, entry.hash);
	}
	return exportBundle({
		...options,
		mode: 'changes',
		baseFingerprint: null,
		toFingerprint: null,
		anchorOverride: landed,
		stateIdHashes: hashes,
		// 对方那份包**已经处理**的路径不进这一环：这些包在严格同步里会被换成对方那一版，
		// 我手里那份只是"比对方旧"，不是"我改过"（见 `ExportOptions.skipPaths`）
		skipPaths: [
			...incoming.header.entries.map(entry => entry.path),
			...incoming.header.deleted.map(item => item.path),
		],
		frozen: true,
		// 记录里识别得出这是流程自己写的那一份记录（不然用户在更新记录里看到一条来路不明的导出）
		logNote: options.logNote ?? '应用前先把本机的东西存下来（接在应用后变成的那个点上）',
	});
}

/**
 * 删掉被新包**完全取代**的旧更新包。
 *
 * **0.14 的"只留"规则**（用户拍板："更新包只留从完整备份到完整备份，或从完整备份到最新状态的，
 * 防止出错"）：一份更新包永远是**相对某一份完整备份**算出来的累积差量，所以
 * **同一份起点、同一形态**的旧包被新包完全说尽了 —— 留着只会让人犯迷糊（"我该发哪一份？"），
 * 也正是"要管理一批包"的来源。于是：
 *
 * - **完整备份**：它是完整清单，谁都能取代（换基准那种方式；还在用老起点上的机器直接应用它就行）；
 * - **同一份起点 ＋ 同一形态（都是"到最新状态"）＋ 我自己导的** → 旧的退休；
 * - **同一份起点 ＋ 同一个终点完整备份**（同一段区间重新导出了一遍）→ 旧的退休。
 *
 * 其余一律留着，并说明（`kept`）的原因：悄悄留着会让人以为"清理没生效"，
 * 或者当成偶发 bug（用户报过：同一个操作第一遍没清、第二遍清了）。特别是
 * **另一台机器从同一份完整备份导出来的那一份**：那装的是**它那一半改动**，删了就丢数据。
 * 唯一例外是**本机已经应用过它**（`appliedBundleIds`）、并且**它的内容已被这次导出完全覆盖**
 * （每个条目同路径同校验值）：那时内容已经进本机状态、新包里也有一份，它就成了过时的包 ——
 * 这一项 0.16.15 起对"两边"都生效，不再只清自己导的；本机后来又改过 / 回退过的对面包不算覆盖，
 * 继续留着当回溯材料。
 *
 * 只删**确定**能删的，条件缺一不可：
 * - 同一个 `changes` 目录里的 `.lsave`（别的目录不碰）；
 * - 是**更新包**（完整备份不碰：那是你的还原点）；
 * - 同一条分支（`lineage` 一致）—— 别的分支的包保持不变；
 * - 版本**严格更小**；而且不是刚写出来的那个；
 * - 对面包还必须**本机应用过它**（不在 `appliedBundleIds` 里的对面包一律留着）。
 *
 * `keepPaths` 是"同一次导出里刚生成的包"：两个都勾时先导完整备份、再导更新包，
 * 不排除它的话，用户明明要了两个，最后只剩完整备份一个。
 *
 * 内容安全性：删掉的那一份包，内容必定还在别处（完整清单里，或同一份起点的新包里）；
 * 读不出头部、或者任何一条不一致的，一律留着（宁可多留，不可误删）。
 */
async function removeSupersededChanges(
	options: ExportOptions,
	header: BundleHeader,
	keep: string,
	/** 新包写入之后本机所在的版本（判"这个旧包是不是比我更新"用它，见下面那段） */
	generation: number,
	/**
	 * 本机**已经应用过**的包：bundleId → 那份包送到的版本（`bundleLog` 的 apply 记录）。
	 *
	 * 从 0.16.15 起，"另一边导的包"不再一律留着：**本机应用过它**（内容已经进本机状态）
	 * 且**它的内容被这次导出完全覆盖**（逐条同路径同大小同校验值），它就是过时的包，可以退休。
	 * 没应用过、或应用后又改过 / 回退过的对面包一律不碰 —— 那可能是对面较新的那一半改动，
	 * 也可能是回溯材料，删了就只能让对方重新导出。
	 */
	applied: ReadonlyMap<string, number> = new Map(),
): Promise<SupersededReport> {
	const dir = bundleDirForMode(options.outDir, 'changes');
	const keepPaths = new Set((options.keepPaths ?? []).map(item => path.resolve(item)));
	keepPaths.add(path.resolve(keep));
	/** 这一份的起点完整备份（完整备份免这一条：它是完整清单，谁都能取代） */
	const myBase = header.mode === 'full' ? null : baselineOfBundle(header);
	/**
	 * **我导完这一份之后用哪一份完整备份上**（判"某个包的起点还有没有人站"用它）：
	 * - 完整备份：它自己；
	 * - 差分更新包：它送到的**终点**那份（接收方变成那儿，而我本来就停在那儿）；
	 * - 更新包：它基于的那份（导出更新包不改变基准）。
	 *
	 * **不能一律拿 `baselineOfBundle(header)`**：那是"包自己的起点"。真机实际出现过 ——
	 * 导一份差分更新包（起点第 320 版、终点第 961 版）时，本机自己那份「961 → 962」的更新包
	 * 被判成"起点 961 没人站"而移到了回收站（它是给对面接下来用的那一份）。
	 */
	const myBaseline = header.mode === 'full'
		? baselineOfBundle(header)
		: (header.targetFullBundle === true
			? (header.targetBaselineHash ?? baselineOfBundle(header))
			: baselineOfBundle(header));
	/** 送到哪个状态（旧版更新包没记 → null，那就只按"起点 ＋ 版本"判断为同一份） */
	const myTarget = header.mode === 'full' ? null : (header.targetBaselineHash ?? null);
	const removed: string[] = [];
	/** 起点已经没人站、因此退休到回收使用的包（与"被新包取代而删掉"分开报，理由不一样） */
	const retired: string[] = [];
	const kept: { name: string; why: string }[] = [];
	/**
	 * 这次导出的内容（路径 → 大小＋校验值）：判"对面包送到的内容有没有被它完全覆盖"。
	 *
	 * 应用过只是"那一刻收到了"；之后本机又改过 / 回退过，旧包里的版本就不再是当前内容，
	 * 它仍然是回溯材料（实测：回退用例里那份包 1→3 代包被误删后，后续步骤就应用不回来了）。
	 * 所以只有**对面包的每个条目都能在新包里原样找到**（同路径、同大小、同校验值）、
	 * 并且**它点名的删除在新包的点名删除里也找得到**，才算覆盖。
	 */
	const myContent = new Map<string, string>(
		(header.entries ?? []).map(entry => [entry.path, `${entry.size}:${entry.hash ?? ''}`]),
	);
	const myDeletes = new Set((header.deleted ?? []).map(entry => entry.path));
	const coverageOf = (other: BundleHeader): string[] => {
		const missing: string[] = [];
		for (const entry of other.entries ?? []) {
			if (myContent.get(entry.path) !== `${entry.size}:${entry.hash ?? ''}`) missing.push(entry.path);
		}
		for (const gone of other.deleted ?? []) {
			if (!myDeletes.has(gone.path)) missing.push(gone.path);
		}
		return missing;
	};
	/** 远程仓库上各台机器写来的 `peer` 记录（`.lsave-peers/<copyId>.json`）：按 copyId 取版本 */
	const peers: PeerState[] = readPeers(options.outDir, header.source?.copyId ?? '', options.vaultName);
	const peerGenerations = new Map<string, number>(peers.map(peer => [peer.copyId, peer.generation]));
	const details: { name: string; bundleId: string | null; why: string }[] = [];
	/**
	 * 对面包能不能退休：返回「留着的理由」，`null` 表示可以走删除。
	 *
	 * 三道闸缺一不可（用户 + 对面 0.16.15 拍板的两条硬条件）：
	 * 1. 本机**应用过**它，而且那次应用的目标版本 ≤ 本机当前版本（回退过就不算）；
	 * 2. **对面也走过这一份包**（它的 `peer` 记录里 generation ≥ 包的 target）——
	 *    否则对面可能还拿这一份当基准；
	 * 3. 内容被这次导出**完全覆盖**（见 `coverageOf`）。
	 */
	const peerKeepReason = (other: BundleHeader, otherCopy: string): string | null => {
		const appliedTarget = applied.get(other.bundleId);
		if (appliedTarget === undefined) {
			return '另一台机器导的、本机还没应用过（对面较新的那一半改动可能只在这一份里），留着';
		}
		if (appliedTarget > generation) {
			return `本机应用它的那一步比现在还靠后（apply target ${appliedTarget} > 本机第 ${generation} 版，`
				+ '回退过），留着';
		}
		const peerGeneration = peerGenerations.get(otherCopy);
		if (peerGeneration === undefined) {
			return '对面包，但远程仓库上没有它的 peer 记录（对表文件），没法确认对面已走过这一份，留着';
		}
		if (peerGeneration < other.targetGeneration) {
			return `对面包，对面仍在使用第 ${peerGeneration} 版（< 包 target 第 ${other.targetGeneration} 版），`
				+ '可能还要拿它当基准，留着';
		}
		const uncovered = coverageOf(other);
		if (uncovered.length > 0) {
			return `对面包、本机应用过但内容没被这次导出完全覆盖（${uncovered.length} 个条目不在新包里，`
				+ '可能是后来改过 / 回退过），留着当回溯材料';
		}
		return null;
	};
	for (const item of await listFiles(dir)) {
		if (!item.name.toLowerCase().endsWith(BUNDLE_EXT)) continue;
		const candidate = path.join(dir, item.name);
		if (keepPaths.has(path.resolve(candidate))) continue;
		let other: BundleHeader;
		try {
			other = (await readBundleInfo(candidate)).header;
		} catch {
			continue; // 读不出头部（不是我们的包 / 传坏了）：不动它
		}
		if (other.mode !== 'changes') continue;
		// 到这儿它就是一个"看着该被取代"的更新包了：没删就得说清为什么
		if (other.lineage !== header.lineage) {
			kept.push({ name: item.name, why: '另一个来源的包（多半是另一台机器另立的基准）' });
			continue;
		}
		/**
		 * **回退环一律留着**：那种包的目标版本号**比起点号还小**（"把大家带回第 39 版"）——
		 * 它是这条线上唯一一份"往回走"的说明，靠后面的正向导出再也生不出来。
		 * 而且它按号比永远显得"旧"：拿版本当闸门时会把它当成过时的包清掉
		 * （回退之后导一次全量，下一次导出就会把那份回退说明删掉 —— 用户看到的是
		 * "我那个包没了"，实测报过这类"同一个操作两遍结论不一样"）。
		 */
		if (other.targetGeneration <= (other.baseGeneration ?? 0)) {
			kept.push({
				name: item.name,
				why: `把大家带回第 ${other.targetGeneration} 版的那一份（回退说明），正向导出生不出来，留着`,
			});
			continue;
		}
		/**
		 * 版本这一道闸：**不许删"比我更新的"包**（那个包可能是更新内容的唯一副本，宁可留着）。
		 *
		 * 比较对象是**新包写入之后本机所在的版本**（`generation`），不是它头部那个 `targetGeneration`：
		 * 完整备份在"内容没动过"时不推进版本（留还原点就是这种），
		 * 那时头部记的还是当前这一代，拿它比会把**同一个版本**的旧更新包判成"不比这次小"而永远清不掉 ——
		 * 用户就会看到"我立了新基准，旧更新包还躺着"（报过）。
		 * 按"写入后的版本"比，内容没动的完整备份照样能把同版本的旧更新包清干净，
		 * 同时"版本更大"（状态文件被换过 / 装过更晚的包）的包仍然一个不碰。
		 */
		if (other.targetGeneration > generation) {
			kept.push({ name: item.name, why: '记的版本不比这次的新（导出过更晚的包）' });
			continue;
		}
		/**
		 * **它的起点已经没人站了 → 谁都用不上它，退休到回收站**（0.18，用户拍板：
		 * "自动清，但只清确定没人使用的"）。
		 *
		 * 判据是"应用它需要什么"：更新包/差分更新包只在**接收方正好仍使用它起点那份完整备份**时
		 * 才收得下（`checkAncestor`），差分更新包的用途更是"把仍使用起点上的机器变成终点那份"。
		 * 所以起点一旦空出来（我不仍使用那儿、远程仓库每台电脑报的 `baselineHash` 也不是它），
		 * 这份包**再也不可能被应用**：它的内容要么是别处已经有的一份完整备份（差分更新包），
		 * 要么是导出方自己仓库里的东西（更新包）。
		 *
		 * 三条边界（都是"宁可多留"的方向）：
		 * - **远程仓库上没有任何别的电脑上报过** → 不动（单机 / 没开 git 时，分不清谁在用）；
		 * - 有一台还报着这个起点 → 不动（它可能就等着这份内容）；
		 * - 旧包没记校验值（`baselineHash` 缺失）→ 不动（识别不出它基于哪一份）。
		 *
		 * 与"被新包取代"那条的区别：那条是删（内容被新包完全覆盖），这条是**移到回收站** ——
		 * 本段代码我们只知道"没人仍使用它的起点"，不能声称它的内容在别处，所以要能恢复。
		 */
		const otherBaseline = baselineOfBundle(other);
		if (
			otherBaseline
			&& otherBaseline !== myBaseline
			&& peers.length > 0
			&& !peers.some(peer => peer.baselineHash === otherBaseline)
		) {
			try {
				await trashBundles(options.outDir, [candidate]);
				retired.push(item.name);
				details.push({
					name: item.name,
					bundleId: other.bundleId ?? null,
					why: `第 ${other.baseGeneration ?? '?'} 版那份已经不是任何电脑的基准了，`
						+ `这份包（第 ${other.baseGeneration ?? '?'} → ${other.targetGeneration} 代）退休到回收站`,
				});
			} catch (error) {
				kept.push({
					name: item.name,
					why: `起点已经没人站了，但移到回收站失败：${error instanceof Error ? error.message : String(error)}`,
				});
			}
			continue;
		}
		/**
		 * 到这儿它就是一份"看着该被取代"的更新包 —— 但**取代只在同一份起点上成立**（见下面那几段）：
		 * 更新包是"相对某一份完整备份"算出来的累积差量，换了起点就是另一条线上的东西。
		 */
		if (header.mode !== 'full') {
			const otherBase = baselineOfBundle(other);
			const otherTarget = other.targetBaselineHash ?? null;
			// **不是同一份起点 → 留着**：换一份完整备份当起点算出来的更新包是另一条线上的东西，
			// 还以那份完整备份为基准的机器要用它
			if (otherBase !== myBase) {
				kept.push({
					name: item.name,
					why: `另一份起点的包（第 ${other.baseGeneration ?? '?'} → ${other.targetGeneration} 代），`
						+ '还有电脑以那份为基准，要用它',
				});
				continue;
			}
			/**
			 * **同一份起点、同一形态 → 新的把旧的全说了，旧的可以退休**（0.14 起的"只留"规则）。
			 *
			 * 因为新模型下一份更新包是**相对同一份完整清单**算的累积差量：新那份装的是
			 * "自起点以来所有变过的"，旧那份装的是其中一个子集，内容还更旧。留着只会让人犯迷糊
			 * （"我该发哪一份？"），也正是用户说的"要管理一批包"。
			 *
			 * 两条不能省：
			 * - **只限同一形态**："到另一份完整备份"的差分更新包与"到最新状态"的更新包终点不一样，各自有用；
			 * - **对面包要看应用记录**：另一台机器导的那一份装的是**它那一半改动**，没应用过就删了会丢数据；
			 *   本机**已经应用过**（`bundleId` 在 `appliedBundleIds` 里）、且它的内容**被这次导出完全覆盖**
			 *   （`coverageOf`）之后，那一半改动已经进本机状态、新包里也有一份，可以退休。
			 */
			const mineIsCheckpoint = header.targetFullBundle === true;
			const otherIsCheckpoint = other.targetFullBundle === true;
			if (mineIsCheckpoint !== otherIsCheckpoint) {
				kept.push({
					name: item.name,
					why: '终点形态不一样（一份送到另一份完整备份，一份送到最新状态），两种各自有用',
				});
				continue;
			}
			if (mineIsCheckpoint) {
				if (otherTarget !== myTarget) {
					kept.push({
						name: item.name,
						why: `同一份起点、但送到的是另一份完整备份（第 ${other.targetGeneration} 版）`,
					});
					continue;
				}
			} else {
				const otherCopy = other.source?.copyId;
				const myCopy = header.source?.copyId;
				if (!otherCopy || !myCopy) {
					kept.push({
						name: item.name,
						why: '识别不出是不是我这台机器导的（另一台导的那一份是它那一半改动），留着',
					});
					continue;
				}
				if (otherCopy !== myCopy) {
					const why = peerKeepReason(other, otherCopy);
					if (why) {
						kept.push({ name: item.name, why });
						continue;
					}
				}
			}
		} else {
			/**
			 * **完整备份取代更新包**：它是完整清单，换基准那种方式上谁都能直接应用它。
			 *
			 * **没应用过的对面包不取代** —— 别的机器从同一分支导出的更新包，装的是
			 * **它那一半改动**，我这份完整备份里根本没有那些内容。凭"我这份是完整的"就把它删了，
			 * 那半边数据就只能靠对方重新导出一次（0.14 起的规矩）。
			 * 本机**已经应用过**的对面包（`appliedBundleIds`）内容已经在本机状态里，
			 * 这份完整备份也含它，可以一起退休。
			 */
			const otherCopy = other.source?.copyId;
			const myCopy = header.source?.copyId;
			if (!otherCopy || !myCopy) {
				kept.push({ name: item.name, why: '识别不出来源（另一台导的那一份是它那一半改动），留着' });
				continue;
			}
			if (otherCopy !== myCopy) {
				const why = peerKeepReason(other, otherCopy);
				if (why) {
					kept.push({ name: item.name, why });
					continue;
				}
			}
		}
		await removeFile(candidate);
		noteBundleRemoved(options.outDir, [candidate]);
		removed.push(item.name);
		const appliedTarget = applied.get(other.bundleId);
		details.push({
			name: item.name,
			bundleId: other.bundleId ?? null,
			why: appliedTarget === undefined
				? '自己导的旧包，被这次导出取代'
				: `对面包：本机 apply target 第 ${appliedTarget} 版 ≤ 第 ${generation} 版，`
					+ `对方第 ${peerGenerations.get(other.source?.copyId ?? '')} 版 ≥ 包 target 第 ${other.targetGeneration} 版`,
		});
	}
	removed.sort();
	retired.sort();
	kept.sort((a, b) => a.name.localeCompare(b.name));
	return { removed, retired, kept, details };
}

/**
 * 换基准时同时导一份「旧基准 → 新完整备份」的差分更新包。
 *
 * 需要它：完整备份太大、按决定**不推 git**，可对端还还在用旧基准上；没有这一份，
 * 它下一次收到的更新包（从新基准算起）会被 `checkAncestor` 判成"基准不一致"，两边就卡住了。
 * 差分更新包的体积很小（只装这两份完整备份之间的差异），对端接收、应用完就以新基准为基准 ——
 * **它手里不需要有新的完整备份**（`apply.ts` 的 `landedOnBaseline` 只处理清单与校验值）。
 *
 * 调用时机：**导出一份完整备份之后**（`beforeHash` 是导出前本机当前使用的这一份）。
 * 没有旧基准（第一次立基准）、或者新包和旧基准是同一份（内容没动）时什么都不做。
 * 失败不抛：把原因交回去，让界面如实说一句（别把已经导好的完整备份也一起变成失败）。
 */
export async function exportRebaselineDiff(
	options: ExportOptions,
	beforeHash: string | null,
	logNote = '换基准：把对方从旧基准带到新完整备份',
): Promise<{ outcome: ExportOutcome | null; error: string | null }> {
	if (!beforeHash) return { outcome: null, error: null };

	let after: string | null;
	try {
		after = (await loadState(options.stateFile)).bundle?.fullHash ?? null;
	} catch (error) {
		return { outcome: null, error: error instanceof Error ? error.message : String(error) };
	}
	if (!after || after === beforeHash) return { outcome: null, error: null };

	try {
		const outcome = await exportBundle({
			...options,
			mode: 'changes',
			// 两端都钉死：起点是旧基准、终点是新完整备份（内容是终点那份包的负载，不是现在的仓库）
			baseFingerprint: beforeHash,
			toFingerprint: after,
			logNote,
		});
		if (outcome.file) return { outcome, error: null };
		return { outcome: null, error: outcome.reason ?? '差分更新包没生成' };
	} catch (error) {
		return { outcome: null, error: error instanceof Error ? error.message : String(error) };
	}
}
