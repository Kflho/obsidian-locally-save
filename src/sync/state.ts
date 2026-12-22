import { randomUUID } from 'node:crypto';
import { readJsonFile, readJsonFileSync, writeJsonAtomic } from './disk';
import type { FileRecord } from './types';

/**
 * 插件自己的状态文件（`sync-state.json`，放在插件目录里）。
 *
 * 记四件事：
 * - **这份副本是谁**（copyId）与**第几代**（generation）—— 同步包靠它判断
 *   "你和我是不是同一条分支"；
 * - **上次导出 / 应用同步包的内容** —— 「只导出改动」与漏包检测靠它；
 * - **内容校验值缓存** —— 降级合并时要用"内容"而不是"时间"来判断文件，
 *   算过的按 size+mtime 缓存，没变过的下次直接复用；
 * - **更新记录与内容校验值** —— 界面上"我用哪、两边一不一样"靠它们。
 *
 * 0.8.0 删除「同步到本地副本」通道时，这里的 `targets`（每个同步目标的基准）
 * 与 `lastSync`（上次同步干了什么）一并删掉了：那条通道是这些对象唯一的读者。
 * 老状态文件里留着这两个字段不读即可（`loadState` 不会把这些文件带进内存）。
 */

export const STATE_FILE_NAME = 'sync-state.json';

export interface BundleBaseline {
	/** 上次导出同步包的时间戳 */
	lastExport: number;
	/**
	 * 上次导出 / 应用之后**两边的内容**（我这边的内容快照）。
	 *
	 * 与 `fullFiles` 的区别（0.14 起）：更新包**不推进基准**，所以这份快照会比
	 * `fullFiles`（本机当前使用的那份完整备份）新 —— 它记的是"我上次跟对方交换时手里是什么样"，
	 * 用来记中间版本（`history`）与算"自上次导出以来动过没有"。
	 */
	files: Record<string, FileRecord>;
	/**
	 * **本机当前使用的这一份完整备份**长什么样（清单）。
	 *
	 * **只有完整备份才算基准**（0.14，用户拍板，见 `docs/reference_docs/technical_solution_docs/只有完整备份才算基准-实施计划.md`）：
	 * 导出 / 应用一份完整备份、或者应用一份"送到另一份完整备份"的差分更新包，这个点才更新。
	 * 导出 / 应用**更新包不改变它** —— 更新包永远是"从这份完整备份到最新状态"的累积差量。
	 *
	 * 用途有两个：
	 * 1. **两边对表**：导更新包时头部带上它的校验值（`fullHash`），对方以同一份完整备份为基准才收得下；
	 * 2. **算"我自基准以来改了什么"**（`describeLocalChanges`），也就是"下一个更新包会装什么"。
	 *
	 * null ＝ 还没导过 / 应用过完整备份，这时不给导更新包（没有起点）。
	 */
	fullFiles: Record<string, FileRecord> | null;
	/** 这份完整备份的版本（＝以它为准的机器手里的版本）；null ＝ 还没有基准 */
	fullGeneration: number | null;
	/**
	 * 这份完整备份的**基准校验值**（`bundle/baseline.ts`）—— 两台机器对表用的令牌。
	 *
	 * 导更新包时头部报的就是它（`baselineHash`）：对方必须**以同一份完整备份为基准**才收得下。
	 * 版本号替代不了它：版本号只说"内容走到第几版"，说不清"我们是不是同一份东西"。
	 * null ＝ 旧状态文件或还没有基准。
	 */
	fullHash: string | null;
	/**
	 * 这份完整备份是**哪份文件**（不含目录）：完整备份就是它自己。
	 * 界面上"我现在用哪一份上"要写出来，光有版本和校验值用户不一致号。
	 * null ＝ 旧状态文件（升级上来的）。
	 */
	fullFile: string | null;
	/**
	 * 自上次完整备份以来，每个文件经历过的版本（不含最新那一版）。
	 *
	 * 接收方靠它识别出"我手里这份是你以前发过的中间版本，不是我自己改的"——
	 * 新模型下这是**常态**（对方以同一份完整备份为基准，可能刚应用过我上一份更新包）。
	 * 导完整备份时整个清空；每个文件最多留 `HISTORY_LIMIT` 个（见 `export.ts`）。
	 */
	history: Record<string, FileRecord[]>;
	/**
	 * 上次导出 / 应用时两边都有的目录（含空文件夹）。
	 *
	 * 应用同步包时靠它区分"这个空目录是对方删掉了"（基准里有、包里没有 → 跟着删）
	 * 与"这个空目录是我独有的"（基准里没有 → 一律保留）。
	 * 老状态文件里没有这一项：那一轮一个目录都不删，之后补上。
	 */
	dirs?: string[];
	/**
	 * **自这份基准以来"出现过、后来没了"的路径** —— 累积删除清单（0.17）。
	 *
	 * 更新包是**累积**的：`deleted` 也得累积，不能只在"删掉它的那一份包"里点一次名。
	 * 反例（真机报的 `live/implement` 反反复复被重建）：那是 base 之后新建的路径，
	 * 按"起点清单 − 现在"永远算不出删除，旧代码靠"上一份状态里还有没有它"临时补一笔；
	 * 这份包一导，状态里就没它了 —— **下一份累积包不再点名**，而没应用中间那份内容、
	 * 直接应用最新包的机器（自动接收按源头只取最新的那一份包）就永远删不掉它。
	 *
	 * 所以记在这里、**每一份更新包都带上**，直到：
	 * - 换基准（导出 / 应用完整备份、应用差分更新包、接上后续基准）—— 新清单本来就不含它；
	 * - 这个路径又出现在仓库里 —— 那时它是正常条目。
	 *
	 * 记录的是**接收方最后见过的那一版**（`size` / `mtime` / `hash`），
	 * 接收方本地改过时 `ghostDeleteAllowed` 会留着它（宁可留着，不删改过的东西）。
	 */
	ghosts?: Record<string, BundleGhost>;
}

/** 一条幽灵删除：路径 + 接收方手里最后那一版的记录 */
export interface BundleGhost {
	size: number;
	mtime: number;
	hash?: string;
}

/** 内容校验值缓存的一条 */
export interface HashRecord {
	size: number;
	mtime: number;
	hash: string;
}

/**
 * **内容校验值**：整个仓库现在长什么样的短校验值（算法见 `sync/state-id.ts`）。
 *
 * 版本号回答"这是第几版内容"、基准校验值回答"从哪一份完整备份分出来的"，
 * 而"此刻两边的文件到底一样吗"只有内容校验值答得准：**编号相同 ＝ 文件内容一致**。
 * 导出时写进包头部，应用完跟自己的比一比，更新记录里每条都记着 ——
 * 打开日志就能确定两边到底同不同步。
 */
export interface StateIdInfo {
	id: string;
	/** 参与编号的文件数 / 目录数（目录含空文件夹） */
	files: number;
	dirs: number;
	/** 其中内容没能核验（单个超过 64MB / 读失败）的文件数，按"大小 + 时间"顶上的 */
	unverified: number;
}

/** 存在状态文件里的内容校验值（多一个"什么时候算的"） */
export interface StateIdRecord extends StateIdInfo {
	at: number;
}

/**
 * 最近一次 git 同步的结果（状态栏与设置页读它）。
 *
 * 只记结果，不记凭据：远程地址在设置里，token 一律不写入磁盘（用系统 git 的 credential helper / SSH）。
 * 旧状态文件没有这一项 → null，界面不显示 git 那半句。
 */
export interface GitSyncRecord {
	at: number;
	ok: boolean;
	/** 本次有没有真的把包推上去 */
	pushed: boolean;
	/** 本次从远程新落下来几个包 */
	pulled: number;
	/** 本次按远程的删除撤下几个包（本机跟着删，回收站里留一份） */
	deleted: number;
	/** 本地领先远程几个提交（没推上去的） */
	ahead: number;
	/** 远程领先本地几个提交（没拉下来的） */
	behind: number;
	/** 失败时那句话（成功了就没有这一项） */
	error?: string;
}

export interface PluginState {
	version: 1;
	/** 这份副本的身份：第一次建状态时生成，之后不变（只用于排查问题） */
	copyId: string;
	/**
	 * 分支：标识"这是同一份内容家族"。
	 *
	 * 换机器搬同步包时，接收方应用完整备份会把分支对齐到包里的（把自己的分支改成包里的），
	 * 之后两边才谈得上"同一个版本号指的是同一份内容"。设备自己另起一条分支是没用的 ——
	 * 两边各数各的，号不一致，更新包也互不采用识。
	 */
	lineage: string;
	/**
	 * **版本号 ＝ 内容在这个分支里的版本号**（定义与三条写入规则见 `bundle/apply.ts`）。
	 *
	 * 一句话：**同一份内容，在任何机器、走任何路径，报出来的版本号都相同** ——
	 * 号更新就是内容更新，号相同就是同一版内容。所以：
	 * - 导更新包 `+1`；导完整备份时内容没动过就**沿用当前**、有真改动才 `+1`；
	 * - **应用任何包都直接采纳包说的那一代**（包括应用一份更老的完整备份时往回走 ——
	 *   内容退回去了，号就该退回去）。**别再写成"只增不减"**：那个旧定义
	 *   （"这份副本见过这条分支的哪一段"）会让两台内容相同的机器报出不同的号，
	 *   "第几代"立即失去意义。
	 */
	generation: number;
	/**
	 * **高水位：这个分支里已经发到第几号了**（只增不减）。
	 *
	 * 单独记一个的原因：`generation` 回答的是"**我的内容**用哪一点" —— 应用一份更老的完整备份
	 * 回退时它会往回走（同一份内容同一个号，这是对的）。可"**新**内容该发第几号"问的是另一件事：
	 * 这个分支里**已经用过**哪些号。
	 *
	 * 没有它时，回退到第 39 版再导出会发「39 → 40」—— 而 40 在历史上早被这条线用过
	 * （39→40→…→54），同一个号底下出现两份不同内容，更新顺序立即乱掉、还从 39 分出一条岔
	 * （用户报告的："39-54-最新更新，回退到 39 之后应该导 54→55，现在却变成 39→40"）。
	 *
	 * 所以：**新内容一律发 `maxGeneration + 1`**；内容没动（沿用当前号）时不动它。
	 * 旧状态文件没有这一项 → 以 `generation` 当起点，之后只增不减。
	 */
	maxGeneration: number;
	/** 上一次应用的同步包 ID：用来发现漏包 */
	lastBundleId: string | null;
	/** 上一次导出的同步包 ID：下一个包会把它记成 parentBundleId */
	lastExportedBundleId: string | null;
	bundle: BundleBaseline | null;
	/** 仓库相对路径 → 内容校验值（懒算，见 hash-cache.ts） */
	hashes: Record<string, HashRecord>;
	/**
	 * **同步包更新记录**（像 git log 那样）：每次导出 / 应用同步包都追加一条。
	 *
	 * 需要有：状态文件只记"现在什么样"，用户看不出"我是从哪份完整备份开始的、
	 * 中间收发过哪些更新包、现在离基准有多远" —— 两台机器来回搬时这些正是最想知道的。
	 * 只留最近 `BUNDLE_LOG_LIMIT` 条（见 bundle/log.ts），别把状态文件撑大。
	 */
	bundleLog: BundleLogEntry[];
	/**
	 * **欠对方一个回传**（暂存）。
	 *
	 * 应用了别人的包之后，我这边可能还有"对方没有"的改动要送回去。**不能立刻生成回传包**：
	 * 对方收到又会生成一个，两边互相套娃、没完没了（用户报过："无限套娃"）。
	 * 所以只记一笔账：下次**导出更新包时一起带上**（那一环本来就是"从当前基准往外延伸"的，
	 * 天然包含我这半 + 对方那半的回声），导完就清掉。没有这个账也不影响正确性，
	 * 纯粹是让界面上说得清"我还欠一次回传"。
	 */
	pendingReturn: {
		at: number;
		/** 收到的那个包的 ID / 文件名 / 来自哪个仓库 */
		bundleId: string;
		file?: string;
		vault?: string;
		/** 我这边还有多少改动没发出去 */
		changes: number;
		deletes: number;
	} | null;
	/**
	 * **我现在的内容校验值**：上一次导出 / 应用之后算的那个（见 `sync/state-id.ts`）。
	 *
	 * 它就是"我这台机器现在的内容校验值"，跟包里那个一比就知道两边同不同步：
	 * 更新记录顶部显示它、每条记录也带着当时的值。老状态文件没有 → null，界面提示
	 * "下次导出 / 应用时会有"。
	 */
	stateId: StateIdRecord | null;
	/**
	 * **处理过的"收到的包"**（自动应用那种方式走的账）。
	 *
	 * 需要有：不记的话，同一个包每隔 30 秒就会被重新检查一次 —— 已经应用过的还好
	 * （`bundleLog` 里有记录），**用户看过、决定先不应用的那些**会一直弹提示。
	 * 只留最近 `INCOMING_LIMIT` 笔，别把状态文件撑大。
	 */
	incoming: IncomingRecord[];
	/**
	 * **内容与"我以为的那个状态"不一致**（应用完核对出来的）。
	 *
	 * 什么时候记：完整备份镜像 / 严格镜像本该变成包那一版，结果有写失败的、有删不掉的目录
	 * （`stateIdCompare !== 'match'`）。**不记的话对外只剩一句"我在第 N 版"** ——
	 * 用户那台机器就报过"第 392 版"，而内容是第 112 版的，连对表文件都这样写，
	 * 对面的人与 agent 全被带偏（本次 112/392 排查就是这样偏离的）。
	 *
	 * 下一次干净写入会自动清掉（`apply.ts` 里那句 `state.applyDrift = null`）。
	 */
	applyDrift: {
		/** 包里报的那个内容校验值（应该变成的点） */
		expected: string;
		/** 实际算出来的内容校验值 */
		actual: string;
		/** 包的目标版本（界面文案里写"第 N 版"） */
		generation?: number | null;
		at: number;
	} | null;
	/** 最近一次 git 同步的结果（没启用 git 时是 null） */
	git: GitSyncRecord | null;
}

/** 「这个包我处理过了」的一笔记录（自动应用那种方式用） */
export interface IncomingRecord {
	/** 包 ID */
	id: string;
	at: number;
	/** 处理结论：already（本地已有）/ applied（自己应用了）/ needs-review（要人看）/ failed */
	note: string;
	/** 包文件名（界面上一致号） */
	file?: string;
	/** 失败原因（failed 时写，截断 500 字） */
	error?: string;
	/**
	 * 连续失败次数（0.15.9 起）：失败的包每 10 分钟自动重试一次，最多 3 次；
	 * 到上限就停（确定性失败，再试只会刷屏）。手动「立即同步」不受这个限制。
	 */
	attempts?: number;
}

/** `state.incoming` 最多留几笔 */
export const INCOMING_LIMIT = 30;

/** 记一笔"这个包处理过了"（自动应用那种方式唯一需要写状态的地方） */
export function rememberIncoming(state: PluginState, record: IncomingRecord): void {
	const list = Array.isArray(state.incoming) ? state.incoming : [];
	list.push(record);
	state.incoming = list.slice(-INCOMING_LIMIT);
}

/** 一条"收发过同步包"的记录（界面上按时间倒着列） */
export interface BundleLogEntry {
	at: number;
	/** 导出（我发出去的）还是应用（我收到的） */
	direction: 'export' | 'apply';
	mode: 'full' | 'changes';
	bundleId: string;
	/** 包文件名（不含目录）：想去找那个包时用得上 */
	file?: string;
	/** 包来自哪个仓库（应用别人的包时才有意义） */
	vault?: string;
	/** 这份包以第几代的完整备份为基准（完整备份是 null） */
	base: number | null;
	/** 应用/导出之后到达的版本 */
	target: number;
	/** 包里装了几个文件 / 点名删了几个 */
	entries: number;
	deleted: number;
	/** 移动/改名操作有几处（版本 2 的包才有；旧记录没有这一项） */
	moves?: number;
	/** 这一次导出 / 应用之后，我这边的内容校验值（见 `sync/state-id.ts`）：两台机器的日志一比就知道同不同步 */
	stateId?: string;
	/**
	 * 这是一份**差分更新包**：从第 base 代**送到第 target 代那一刻**（而不是"到我现在的仓库"）。
	 *
	 * 导它的时候我这边什么都不推进（内容取自终点那份完整备份），所以这一条里的 `stateId`
	 * 记的是**终点那一刻**的内容校验值 —— 界面上要写明白，不然用户会以为"我现在就是这个状态"。
	 */
	checkpoint?: boolean;
	/**
	 * 这一条记录**为什么而来**（中文短语，写进「更新记录」）。
	 *
	 * 用在流程自己发起的那两次导出上：应用别人的包之前"先把我的改动存成包"、
	 * 应用成功之后"把那一环接到新基准上"。不写说明的话，用户在更新记录里看到的是
	 * 两条来路不明的导出，会以为插件在乱写包（用户报过"我没看到改动的包"，
	 * 当时就是没法从记录里识别出哪一条是它）。
	 */
	note?: string;
}

export function emptyState(): PluginState {
	return {
		version: 1,
		copyId: randomUUID(),
		lineage: randomUUID(),
		generation: 0,
		maxGeneration: 0,
		lastBundleId: null,
		lastExportedBundleId: null,
		bundle: null,
		hashes: {},
		bundleLog: [],
		pendingReturn: null,
		stateId: null,
		incoming: [],
		applyDrift: null,
		git: null,
	};
}

/** 状态文件里的内容校验值：字段类型不对（手改过、一半写入）就当没有，别让界面显示个假的 */
function normalizeStateId(raw: StateIdRecord | null | undefined): StateIdRecord | null {
	if (!raw || typeof raw.id !== 'string' || !raw.id) return null;
	return {
		id: raw.id,
		files: typeof raw.files === 'number' ? raw.files : 0,
		dirs: typeof raw.dirs === 'number' ? raw.dirs : 0,
		unverified: typeof raw.unverified === 'number' ? raw.unverified : 0,
		at: typeof raw.at === 'number' ? raw.at : 0,
	};
}

export async function loadState(absPath: string): Promise<PluginState> {
	return normalizeState(await readJsonFile<Partial<PluginState>>(absPath));
}

/** 同一路径的初始化任务：并发调用共用一份结果，避免生成两个 copyId / lineage */
const pendingStateInit = new Map<string, Promise<PluginState>>();

/**
 * 读取状态文件；文件不存在、损坏或缺少身份字段时创建一份并立即写入磁盘。
 *
 * 写对表文件、执行同步前从这里读取：`loadState` 在文件不存在时每次都会生成新的 copyId / lineage，
 * 两处同时调用会各写一份对表文件，状态栏把同一台电脑算成多台。
 */
export function ensureState(absPath: string): Promise<PluginState> {
	const running = pendingStateInit.get(absPath);
	if (running) return running;
	const task = initializeState(absPath);
	pendingStateInit.set(absPath, task);
	const done = (): void => {
		if (pendingStateInit.get(absPath) === task) pendingStateInit.delete(absPath);
	};
	void task.then(done, done);
	return task;
}

async function initializeState(absPath: string): Promise<PluginState> {
	const raw = await readJsonFile<Partial<PluginState>>(absPath);
	const needsInit = !raw || raw.version !== 1
		|| typeof raw.copyId !== 'string' || raw.copyId === ''
		|| typeof raw.lineage !== 'string' || raw.lineage === '';
	const state = normalizeState(raw);
	if (needsInit) await writeJsonAtomic(absPath, state);
	return state;
}

/**
 * 同步读状态：**只给设置面板那类同步渲染的地方用**（"更新包从哪个状态到哪个状态"
 * 的选项要立即列出来，等不了 await）。语义与 `loadState` 完全一样 —— 共用同一套收敛，
 * 所以手改坏的状态文件两条路读出来也一样。
 */
export function loadStateSync(absPath: string): PluginState {
	return normalizeState(readJsonFileSync<Partial<PluginState>>(absPath));
}

/** 读到的原始 JSON → 一份完整的状态（缺字段补默认、脏字段丢弃） */
function normalizeState(raw: Partial<PluginState> | null): PluginState {
	if (!raw || raw.version !== 1) return emptyState();
	return {
		version: 1,
		// 老状态文件里没有 copyId / lineage（升级上来的）：补一个
		copyId: typeof raw.copyId === 'string' && raw.copyId ? raw.copyId : randomUUID(),
		lineage: typeof raw.lineage === 'string' && raw.lineage ? raw.lineage : randomUUID(),
		generation: typeof raw.generation === 'number' ? raw.generation : 0,
		// 老状态文件没有高水位（升级上来的）：拿当前的号当起点，之后只增不减
		maxGeneration: typeof raw.maxGeneration === 'number' && raw.maxGeneration > 0
			? raw.maxGeneration
			: (typeof raw.generation === 'number' && raw.generation > 0 ? raw.generation : 0),
		lastBundleId: raw.lastBundleId ?? null,
		lastExportedBundleId: raw.lastExportedBundleId ?? null,
		bundle: raw.bundle
			? {
				lastExport: raw.bundle.lastExport ?? 0,
				files: raw.bundle.files ?? {},
				fullFiles: raw.bundle.fullFiles ?? null,
				fullGeneration: raw.bundle.fullGeneration ?? null,
				// 老状态文件没有这一项（升级上来的）：判成"说不清"，界面会说明只能逐文件合并
				fullHash: raw.bundle.fullHash ?? null,
				fullFile: raw.bundle.fullFile ?? null,
				history: raw.bundle.history ?? {},
				dirs: raw.bundle.dirs ?? [],
				// 旧状态文件没有这一项：从空开始记，下一次导出把该点名的补上
				ghosts: raw.bundle.ghosts ?? {},
			}
			: null,
		hashes: raw.hashes ?? {},
		bundleLog: Array.isArray(raw.bundleLog) ? raw.bundleLog : [],
		pendingReturn: raw.pendingReturn ?? null,
		// 老状态文件没有这一项 → null：界面提示"下次导出 / 应用时会算一个"
		stateId: normalizeStateId(raw.stateId),
		// 老状态文件没有这一项（那个年代还没有自动应用）：空表 ＝ 从头开始记
		incoming: Array.isArray(raw.incoming) ? raw.incoming : [],
		// 老状态文件没有这一项（还没有"内容与那一代不一致"的记录）：没有就是 null
		applyDrift: raw.applyDrift && typeof raw.applyDrift.expected === 'string' && typeof raw.applyDrift.actual === 'string'
			? {
				expected: raw.applyDrift.expected,
				actual: raw.applyDrift.actual,
				generation: typeof raw.applyDrift.generation === 'number' ? raw.applyDrift.generation : null,
				at: typeof raw.applyDrift.at === 'number' ? raw.applyDrift.at : 0,
			}
			: null,
		git: normalizeGit(raw.git),
	};
}

/** 状态文件里的 git 同步记录：形状不对就当没有（别让界面显示一条假结果） */
function normalizeGit(raw: Partial<GitSyncRecord> | null | undefined): GitSyncRecord | null {
	if (!raw || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
	const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
	return {
		at: raw.at,
		ok: raw.ok === true,
		pushed: raw.pushed === true,
		pulled: count(raw.pulled),
		deleted: count(raw.deleted),
		ahead: count(raw.ahead),
		behind: count(raw.behind),
		...(typeof raw.error === 'string' && raw.error !== '' ? { error: raw.error } : {}),
	};
}

export async function saveState(absPath: string, state: PluginState): Promise<void> {
	await writeJsonAtomic(absPath, state);
}

/**
 * 版本号走（**只在同步包这一条通道上**）的做法：
 *
 * 导出一个包 +1、应用一个包跳到包里的 targetGeneration（但只增不减，见 `bundle/apply.ts`）。
 * 它不是版本号，只回答"你手上这份是不是我导出这个包时以为的那一份"。
 * 0.8.0 之前这里还写着"本地文件夹同步有自己的 per-target 基准、别混在一起" ——
 * 那条通道已经删除了，现在只有包这一条线在数版本。
 */

/** 这份副本在同步包里的身份 */
export function copyRef(state: PluginState): { copyId: string; generation: number } {
	return { copyId: state.copyId, generation: state.generation };
}

/**
 * 抬高**高水位**（只增不减）：把"发出过 / 见过"的版本号都过一遍。
 *
 * 两个调用点：**导出**写下某个号之后、**应用**别人的包采纳它报的号之后。
 * 它不参与"我用哪一点"（那是 `generation`，回退时会往回走），
 * 只保证"这个分支里发过的号不会被第二次发出去"（见 `maxGeneration` 那段）。
 */
export function raiseGeneration(state: PluginState, ...values: (number | null | undefined)[]): void {
	let highest = typeof state.maxGeneration === 'number' ? state.maxGeneration : 0;
	for (const value of values) {
		if (typeof value === 'number' && Number.isFinite(value) && value > highest) highest = value;
	}
	state.maxGeneration = highest;
}

/** 校验值缓存的键：路径 + 形态，形态变了缓存就作废 */
export function cachedHash(state: PluginState, path: string, record: FileRecord): string | null {
	const entry = state.hashes[path];
	if (!entry) return null;
	return entry.size === record.size && entry.mtime === record.mtime ? entry.hash : null;
}

export function rememberHash(state: PluginState, path: string, record: FileRecord, hash: string): void {
	// 校验值缓存只用来**区分**文件，不做密码学用途，所以存 16 位（64 bit）就够：
	// 一万个文件的碰撞概率约 10⁻¹²，而状态文件能小一大截（用户的仓库一万个文件时省 1.4 MB）
	state.hashes[path] = { size: record.size, mtime: record.mtime, hash: hash.slice(0, HASH_KEEP) };
}

/** 校验值缓存里保留多少位十六进制字符 */
export const HASH_KEEP = 16;

/** 清掉已经不在仓库里的校验值，别让状态文件无限长大 */
export function pruneHashes(state: PluginState, present: Set<string>): void {
	for (const path of Object.keys(state.hashes)) {
		if (!present.has(path)) delete state.hashes[path];
	}
}
