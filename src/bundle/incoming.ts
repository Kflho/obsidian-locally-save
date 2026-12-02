import path from 'node:path';
import { baselineResetHint, executeBundlePlan, isDestructivePlan, landsOnTarget, planBundleApply, recoverToBaselineAndApply } from './apply';
import { debugEvent } from '../debugLog';
import type { ApplyOptions, ApplyPlan } from './apply';
import { baselineOfBundle } from './baseline';
import { listBundles } from './manage';
import type { ManagedBundle } from './manage';
import { loadState, rememberIncoming, saveState } from '../sync/state';
import type { IncomingRecord, PluginState } from '../sync/state';

/**
 * 失败的包**自动重试几次**（用户拍板的"持续协同，没问题就别让人管"）。
 *
 * 不只靠手动的「立即同步」的原因：包失败往往是一时的（包还没复制完、对面正在重写、
 * 完整备份临时不在），而记录成 `failed` 之后自动节拍就不再挑它 —— 用户不点，
 * 两边就永远差一截，而且**没有第二个人知道为什么**（283 就是这样被阻塞的）。
 *
 * 边界（别改成无限重试）：
 * - 最多 `MAX_FAILED_ATTEMPTS` 次，再多就是确定性失败，重试只会刷屏；
 * - 两次之间至少隔 `RETRY_FAILED_AFTER_MS`，否则每 30 秒一次；
 * - 手动「立即同步」不受次数限制（用户明确点了就该再试）；
 * - `dismissed` / `applied` 永远不重挑。
 */
export const MAX_FAILED_ATTEMPTS = 3;
export const RETRY_FAILED_AFTER_MS = 10 * 60 * 1000;

/**
 * 远程仓库上有没有**同一代、更晚导出**的包 —— 口径：**同一代只采用最新的那一份包**
 * （用户 2026-10-26 拍板："更新包只留最新的就行了"）。
 *
 * 2026-10-26 真机事故：两台机器各自导过第 563 版、内容不同（其中一份还带着一条临时笔记）。
 * 先应用最新那份、再回头吃同版本旧的那份 → **删掉的文件复活**。所以在应用一份更新包之前，
 * 先看同版本里有没有更晚创建的；有就先让位，等最新那份来。
 *
 * 只比"同版本更新"，不拦往回走的恢复包（`download` / 锚点恢复本来就是往回拉）。
 */
export function hasNewerSameGenerationSibling(
	others: { header?: { mode?: string; targetGeneration?: number; bundleId?: string; created?: number } | null }[],
	mine: { mode?: string; targetGeneration?: number; bundleId?: string; created?: number } | null | undefined,
): boolean {
	if (!mine || mine.mode !== 'changes') return false;
	const generation = mine.targetGeneration ?? 0;
	const created = mine.created ?? 0;
	return others.some(item => {
		const other = item.header;
		if (!other || other.mode !== 'changes') return false;
		if ((other.targetGeneration ?? 0) !== generation) return false;
		if ((other.bundleId ?? '') === (mine.bundleId ?? '')) return false;
		return (other.created ?? 0) > created;
	});
}

/**
 * 「收到的包」—— **自动应用**那一步要用的挑选与判断。
 *
 * 需要有这个功能：删除「同步到本地副本」之后，接收端只剩手动一条路
 * （打开 Obsidian → 选包 → 看报告 → 应用）。文件搬过来了却没人点，两边就不一致 ——
 * 这是包通道唯一的"手感缺口"。补法如下：
 *
 * **每 30 秒检查一次同步包文件夹，按「方向」决定处理**（策略见 `IncomingPolicy`）的做法：
 * - 默判断（没开 git、或 direction 都不是）＝只处理**更新包 / 差分更新包**、只做不会动到本地已有东西的：
 *   要删文件 / 删空目录 / 覆盖本地改动 / 会产生冲突副本 → 一律不动手，只提示一句；
 * - **仅拉**（`download`，只收不发）＝跟对面保持一致：完整备份也收，会删 / 覆盖的也照做，
 *   本机改动进回收目录（`apply.strictness = 'mirror'` ＋ `alignToPeer`）—— 调用方开 `force`；
 * - **双向**（`both`）＝先弹一句确判断（`confirm`），确认后才应用；应用完由调用方把本机改动回传。
 * - **按基准收**（0.14 起）：只有"起点正好是本机当前使用的那一份完整备份"的包才收得下；
 *   同一份基准上同一个源头只取**最新**那一份（更新包是累积的，先应用旧的就等于往回退一格），
 *   别的源头的各自都要应用（那是各自那一半改动）；
 * - 我自己的导出、已经处理过的包，一律跳过（见 `pickIncoming`）；
 * - 每处理一个包都在状态文件里记一笔（`state.incoming`），所以不会每 30 秒重复提示。
 *
 * 这个文件不 import obsidian：挑选与判断都是纯逻辑，测试能拿临时目录直接运行。
 */

/** 一个"等着处理"的包 */
export interface IncomingCandidate {
	bundle: ManagedBundle;
	bundleId: string;
}

/** `pickIncoming` 的选项 */
export interface PickIncomingOptions {
	/**
	 * 把上次停在「要人检查一次 / 失败了」的包**重新挑出来**（`needs-review` / `failed`）。
	 *
	 * 谁开：**手动的「立即同步」**。用户明确点了同步，就该再试一次 —— 不然一个被拦截的包
	 * 会永远躺在那里：两台机器的代数差着一截（用户报告的 108 / 109），点同步却只说"已经最新"。
	 * 自动节拍（每 30 秒）不开：那会每半分钟弹一次同一句。
	 *
	 * `applied`（做完了）与 `dismissed`（用户自己点的取消）**不重挑**：见下面 `pickIncoming` 的说明。
	 */
	retryBlocked?: boolean;
}

/**
 * 挑出**还没处理过**的包（新的排前面 —— `listBundles` 按同样的顺序排列）。
 *
 * 跳过的四种：
 * - 头部读不出来（不是我们的包 / 传坏了）：界面里列得出来，但自动这种方式不碰它；
 * - 我自己的导出 / 已经应用过的（`bundleLog` 里记着的）；
 * - 源头就是我这台机器（`source.copyId` 相同）—— 就算日志被裁掉了也识别得出来；
 * - 已经决定过的（`state.incoming` 里有记录）—— 只有 `retryBlocked` 时放行那两类
 *   "还没做完"的（`needs-review` / `failed`）。
 *
 * 完整备份**也在候选里**：它不自动应用，但要提示一句（不然用户以为自动那步坏了）。
 */
export function pickIncoming(
	bundles: ManagedBundle[],
	state: PluginState,
	options: PickIncomingOptions = {},
): IncomingCandidate[] {
	// 同一个包可能被记过好几笔（先 needs-review、重试后 applied）：**以最后一笔为准**
	const decided = new Map<string, IncomingRecord>();
	for (const item of state.incoming ?? []) decided.set(item.id, item);
	const logged = new Set((state.bundleLog ?? []).map(entry => entry.bundleId));
	const out: IncomingCandidate[] = [];
	for (const bundle of bundles) {
		const header = bundle.header;
		if (!header) continue;
		if (logged.has(header.bundleId)) continue;
		if (header.source?.copyId === state.copyId) continue;
		const record = decided.get(header.bundleId);
		if (record) {
			const manual = options.retryBlocked === true
				&& (record.note === 'needs-review' || record.note === 'failed');
			const autoRetry = record.note === 'failed'
				&& (record.attempts ?? 0) < MAX_FAILED_ATTEMPTS
				&& Date.now() - record.at >= RETRY_FAILED_AFTER_MS;
			if (!manual && !autoRetry) continue;
		}
		/**
		 * **比本机更旧的更新包不自动"整体替换"**（0.16.10）。
		 *
		 * 注意：这里**不能一刀切跳过** —— 同一份基准上另一个源头导的包，号可能比本机小，
		 * 但装的是"对方那一半改动"，`normal` 三方合并必须把它合进来（否则丢一半数据）。
		 * 真正要防的是"整体替换成旧状态"，那道闸在 `apply.ts`（只对严格档生效）。
		 */
		out.push({ bundle, bundleId: header.bundleId });
	}
	return out;
}

/**
 * 远程仓库上**看过、但没应用成功**的那些（`needs-review` / `failed`）。
 *
 * 给「立即同步」那句总结用：不能让用户看到"没有新改动"就以为没事 ——
 * 明明还有一份包躺着、两边的内容校验值也不一样（用户报告的"一台 108、一台 109，
 * 点同步都提示已经最新"）。
 */
export function unappliedIncoming(bundles: ManagedBundle[], state: PluginState): IncomingCandidate[] {
	const decided = new Map<string, string>();
	for (const item of state.incoming ?? []) decided.set(item.id, item.note);
	const logged = new Set((state.bundleLog ?? []).map(entry => entry.bundleId));
	const out: IncomingCandidate[] = [];
	for (const bundle of bundles) {
		const header = bundle.header;
		if (!header || logged.has(header.bundleId)) continue;
		if (header.source?.copyId === state.copyId) continue;
		const note = decided.get(header.bundleId);
		if (note !== 'needs-review' && note !== 'failed') continue;
		out.push({ bundle, bundleId: header.bundleId });
	}
	return out;
}

/** 检查一次同步包文件夹里有没有"给我的新包" */
export async function listIncoming(baseDir: string, stateFile: string): Promise<IncomingCandidate[]> {
	const state = await loadState(stateFile);
	return pickIncoming(await listBundles(baseDir), state);
}

/** 一次自动应用的结果：给界面报账用 */
export type IncomingOutcome =
	/** 包里的东西本地已经有了（没有动作） */
	| { kind: 'already'; file: string }
	/** 自己应用完了 */
	| {
		kind: 'applied';
		file: string;
		plan: ApplyPlan;
		written: number;
		deleted: number;
		restored: number;
		stateIdCompare: string;
		pending: number;
		/**
		 * 这一份是**强制回退到基准再应用**才落下的（第一遍没对上）。
		 * 「仅拉」的严格相等就是靠它保底的，界面要如实说一句。
		 */
		recovered?: boolean;
	}
	/** 会动到本地已有的东西：没自动应用，等用户自己决定 */
	| { kind: 'needs-review'; file: string; why: string }
	/** 用户在确认窗里点了取消：记一笔就不再问，也不提示（他刚刚才做过选择） */
	| { kind: 'dismissed'; file: string }
	/** 试了但失败了 */
	| { kind: 'failed'; file: string; error: string };

/**
 * 接收策略：**由「方向」决定**（拼装见 `ui/actions.ts` 的 `incomingPolicy`）。
 *
 * 默认一个都不开 ＝ 老的安全边界（只自动应用不会动本地已有东西的更新包）。
 */
export interface IncomingPolicy {
	/**
	 * 会删文件 / 删空目录 / 覆盖本地改动 / 产生冲突副本时也照做。
	 *
	 * **只有「仅拉」才开**：那台机器的职责就是"变成对面那样"，
	 * 本机被覆盖 / 删掉的东西进回收目录（`strictness: 'mirror'` 必然备份）。
	 * 「双向」不靠它：那边是**逐包确认**（`confirm`）—— 用户点了「应用」就等于
	 * 对这一份放了行，不必再开一个全局的 `force`。
	 */
	force?: boolean;
	/** 完整备份也自动应用（默认不；「仅拉」才开 —— 它可能删掉本机独有的文件） */
	allowFull?: boolean;
	/** 覆盖应用参数（「仅拉」用 `strictness: 'mirror'` ＋ `alignToPeer`：目标 ＝ 对面那一点） */
	apply?: Partial<ApplyOptions>;
	/**
	 * 动手前问一句；返回 false ＝ 这次不应用（`kind: 'dismissed'`）。
	 * 「双向」用它在界面弹确认窗 —— 注意这里是**异步**的，窗口开着时这一轮接收就停在这儿。
	 *
	 * 返回 `'defer'`：现在问不了（窗口不在前台 / 没有可交互的界面）—— 别挂起，
	 * 记 `needs-review`，等用户手动同步时再问。REST / 后台节拍触发时就是这种情形。
	 */
	confirm?: (candidate: IncomingCandidate, plan: ApplyPlan) => Promise<boolean | 'defer'>;
}

/**
 * 处理一个包：算一遍 → 安全就自己应用，不安全就只报一句。
 *
 * 「不安全」只对**没人问过**的那种方式成立：默认策略里会删 / 会覆盖的包只记 `needs-review`
 * （老的安全边界，一个字都不能松）。**问过并确已经确认**（`policy.confirm` 返回 true）就照做 ——
 * 用户已经看过"会删几个、覆盖几个"那份账，再拦一次等于让他白点（见 `handleIncoming` 里那段）。
 *
 * 无论走哪条路都会在状态文件里**记一笔**（`rememberIncoming`），
 * 所以同一个包只处理一次 —— 不会每 30 秒弹一遍（手动「立即同步」会重试 `needs-review` / `failed`）。
 */
export async function handleIncoming(
	options: ApplyOptions,
	candidate: IncomingCandidate,
	policy: IncomingPolicy = {},
): Promise<IncomingOutcome> {
	const file = candidate.bundle.file;
	const name = path.basename(file);
	try {
		// 完整备份默认不自动应用：它可能删掉本机独有的文件，只提示一句让人自己看。
		// 「仅拉」是"变成对面那样"，调用方会开 allowFull —— 那不是悄悄删，是用户的明确选择。
		if (candidate.bundle.header?.mode !== 'changes' && !policy.allowFull) {
			debugEvent('incoming.skip', {
				file: name,
				bundleId: candidate.bundleId,
				reason: 'full-not-auto',
				targetGeneration: candidate.bundle.header?.targetGeneration,
			});
			await rememberDecision(options.stateFile, candidate.bundleId, 'needs-review', name);
			return {
				kind: 'needs-review',
				file: name,
				why: '完整备份可能会删掉你本机独有的文件，所以不自动应用',
			};
		}

		let applyOptions: ApplyOptions = policy.apply ? { ...options, ...policy.apply } : options;
		/**
		 * **差分更新包一律按严格镜像应用**（0.18，硬边界，不是提示）。
		 *
		 * 差分更新包（头部 `targetFullBundle`）送到的是**另一份完整备份**，应用完我就该以那份为基准。
		 * 跟着 `normal` 合并走会坏在这件事上：合并档把"我这一半"留下，而 `apply.ts` 算新基准
		 * 用的是"应用前的清单 ＋ **真的写成了一致**的条目 − 点名删除" —— 冲突里赢下本机那一版
		 * 的路径因此不在清单里，新基准令牌就记成**祖先那一版**：既不等于旧基准，也不等于包里报的
		 * `targetBaselineHash`（实测：`test/rebaseline.test.ts` 第 5 组末尾那条对照）。
		 * 之后对面按新基准导出的更新包一律"基准不一致"，这台机器就永远卡住了。
		 *
		 * 镜像档下结果是确定的 ＝ 包里那一点，写入校验值正好等于头部报的那个。
		 * 代价：本机被覆盖 / 多出来的文件进回收目录（严格档必然备份），可以恢复；
		 * 「双向」方向仍会先问一句（`policy.confirm`），只有开了无人值守那种方式才直接落。
		 */
		if (candidate.bundle.header?.targetFullBundle === true && applyOptions.strictness !== 'mirror') {
			applyOptions = { ...applyOptions, strictness: 'mirror' };
		}

		/**
		 * **同一代只采用最新的那一份**（用户 2026-10-26 拍板："更新包只留最新的就行了"）。
		 *
		 * 真机事故：两台机器各自导过第 563 版、内容不同（我这台那份里还带着一条临时笔记）。
		 * 对方先删了笔记，随后又吃到我这台那份同版本包 → **删掉的文件复活**。
		 * 所以：远程仓库上有更晚创建的同版本包时，这份先不应用 —— 等最新那份来处理。
		 *
		 * 只比"同版本且更新"，不拦"往回"的恢复包：`download`/恢复路径本来就要把本机拉回
		 * 对面那一点，那是用户明确选的方向，不能按这条挡。
		 */
		if (candidate.bundle.header?.mode === 'changes' && options.bundleDir) {
			const newer = hasNewerSameGenerationSibling(
				await listBundles(options.bundleDir),
				candidate.bundle.header,
			);
			if (newer) {
				// 排障要能回答「这份没吃」的原因：把同版本里谁更新记下来
				debugEvent('incoming.skip', {
					file: name,
					bundleId: candidate.bundleId,
					reason: 'newer-same-generation-sibling',
					targetGeneration: candidate.bundle.header.targetGeneration,
				});
				await rememberDecision(options.stateFile, candidate.bundleId, 'needs-review', name);
				return {
					kind: 'needs-review',
					file: name,
					why: `同一代（第 ${candidate.bundle.header.targetGeneration ?? 0} 版）还有更晚导出的包，`
						+ '只吃最新那份，这份先不应用',
				};
			}
		}

		/**
		 * **「仅拉」的保底**：本机被改乱、算不出计划时别直接记成失败 ——
		 * 有基准完整备份 + 这份包，信息就是全的：强制回退到基准，再应用一遍就落。
		 * 用户的原话："不管本机怎么改过，有完整备份和对应更新包就一定能成功。"
		 */
		let plan: ApplyPlan;
		try {
			plan = await planBundleApply(applyOptions);
		} catch (error) {
			if (policy.force && candidate.bundle.header?.mode === 'changes') {
				/**
				 * 先看"是不是包声明的起点就在本机"（0.16.1）：那种情况按**它**镜像对齐，
				 * 而不是按"我记录里的基准"—— 现场是"我记的那份是老遗留，包里写的起点才是对的"。
				 */
				const hint = baselineResetHint(error);
				const again = await recoverToBaselineAndApply({
					...applyOptions,
					...(hint ? { baselineOverride: { file: hint.file } } : {}),
				});
				await rememberDecision(options.stateFile, candidate.bundleId, 'applied', name);
				debugEvent('incoming.applied', {
					file: name,
					bundleId: candidate.bundleId,
					baseGeneration: again.plan.info.header.baseGeneration,
					targetGeneration: again.plan.info.header.targetGeneration,
					strictness: applyOptions.strictness,
					alignToPeer: again.plan.alignToPeer === true,
					written: again.result.written,
					deleted: again.result.deleted,
					stateIdCompare: again.result.stateIdCompare,
					recovered: true,
				});
				return {
					kind: 'applied',
					file: name,
					plan: again.plan,
					written: again.result.written,
					deleted: again.result.deleted,
					restored: again.result.restored,
					stateIdCompare: again.result.stateIdCompare,
					pending: (again.plan.report.pendingChanges ?? 0) + (again.plan.report.pendingDeletes ?? 0),
					recovered: true,
				};
			}
			throw error;
		}
		const report = plan.report;

		// 包里没有新东西（本地已经一致）：记一笔，不打扰。
		// **"只有空文件夹要补建"也算有东西**：列出来的空目录也是内容（见 AGENTS），
		// 只按文件动作判"已经有了"会把一份"新建空文件夹"的包直接记成 already、再也不碰它。
		if (plan.actions.length === 0 && plan.foldersToRemove.length === 0 && report.foldersToCreate === 0) {
			await rememberDecision(options.stateFile, candidate.bundleId, 'already', name);
			return { kind: 'already', file: name };
		}

		/**
		 * 「双向」：先问一句。取消就记一笔 dismissed —— 同一个包不再弹第二次
		 * （用户刚刚亲手做过选择，再弹就是烦人；想应用还能从「打开同步包并应用…」手动来）。
		 *
		 * **他点了「应用」＝ 看过这份账了**，下面那一项"会删文件就不动手"的保底**不能再用**：
		 * 那份保底是给**没人问过**的自动路径准备的。这里是"问过了、用户选了应用"，
		 * 再拦一次等于让他白点一下 —— 而且包被记成 `needs-review`、以后再也不会被挑出来，
		 * 两边就永远差着一代（用户报告的"一台 108、一台 109，点同步都提示已经最新"）。
		 */
		let confirmed = false;
		if (policy.confirm) {
			const answer = await policy.confirm(candidate, plan);
			if (answer === 'defer') {
				// 窗口不在前台：确认框没人能点。**不能一直等着**（syncNow 的锁会一直占着，
				// 后面每次同步都只写一笔 sync.start 就没了，用户看到的就是"命令 204、没反应"）。
				// 记成 needs-review：手动「立即同步」会再挑它、再问一次。
				await rememberDecision(options.stateFile, candidate.bundleId, 'needs-review', name);
				return {
					kind: 'needs-review',
					file: name,
					why: '窗口不在前台，没弹确认框；回到 Obsidian 再同步一次会再问',
				};
			}
			if (!answer) {
				await rememberDecision(options.stateFile, candidate.bundleId, 'dismissed', name);
				return { kind: 'dismissed', file: name };
			}
			confirmed = true;
		}

		if (!policy.force && !confirmed && isDestructivePlan(plan)) {
			const parts: string[] = [];
			if (report.deletes > 0) parts.push(`删 ${report.deletes} 个文件`);
			if (plan.foldersToRemove.length > 0) parts.push(`删 ${plan.foldersToRemove.length} 个空文件夹`);
			if (report.conflicts > 0) parts.push(`${report.conflicts} 处两边都改过`);
			if (report.forcedOverwrites > 0) parts.push(`覆盖 ${report.forcedOverwrites} 处本地改动`);
			if (report.moveReplacements > 0) parts.push(`${report.moveReplacements} 处移动的目标位置已经有东西`);
			const why = parts.length > 0 ? parts.join('、') : '会动到本地已有的东西';
			await rememberDecision(options.stateFile, candidate.bundleId, 'needs-review', name);
			return { kind: 'needs-review', file: name, why };
		}

		let result = await executeBundlePlan(plan, applyOptions);
		/**
		 * **「仅拉」做完了要核对**：这个方向的承诺是"跟对面严格相等"。
		 * 有动作没写入、或者编号不一致（本机被改乱过）→ 强制回退到基准再应用一遍。
		 * 这是"不管本机怎么改过都能成功"的最后一道闸（`recoverToBaselineAndApply`）。
		 */
		let recovered = false;
		const broken = result.failed.length > 0
			|| result.effects?.ok === false
			|| (plan.alignToPeer === true && result.stateIdCompare !== 'match');
		if (policy.force && broken && plan.info.header.mode === 'changes') {
			const again = await recoverToBaselineAndApply(applyOptions);
			plan = again.plan;
			result = again.result;
			recovered = true;
		}
		await rememberDecision(options.stateFile, candidate.bundleId, 'applied', name);
		// 真机排障要的就是这一行：哪份包、从哪一代到哪一代、动了什么、编号对没对上
		debugEvent('incoming.applied', {
			file: name,
			bundleId: candidate.bundleId,
			baseGeneration: plan.info.header.baseGeneration,
			targetGeneration: plan.info.header.targetGeneration,
			strictness: applyOptions.strictness,
			alignToPeer: plan.alignToPeer === true,
			written: result.written,
			deleted: result.deleted,
			restored: result.restored,
			conflicts: plan.report.conflicts,
			forcedOverwrites: plan.report.forcedOverwrites,
			stateIdCompare: result.stateIdCompare,
			recovered,
		});
		return {
			kind: 'applied',
			file: name,
			plan,
			written: result.written,
			deleted: result.deleted,
			restored: result.restored,
			stateIdCompare: result.stateIdCompare,
			pending: (plan.report.pendingChanges ?? 0) + (plan.report.pendingDeletes ?? 0),
			...(recovered ? { recovered: true } : {}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// 日志里带上包头部坐标：只有文件名时，事后不一致是哪一份基准/目标版本
		const header = candidate.bundle.header;
		debugEvent('incoming.failed', {
			file: name,
			bundleId: candidate.bundleId,
			mode: header?.mode,
			generated: header?.baseGeneration,
			targetGeneration: header?.targetGeneration,
			baselineHash: header?.baselineHash,
			targetBaselineHash: header?.targetBaselineHash,
			peerStateId: header?.stateId?.id,
		}, error);
		await rememberDecision(options.stateFile, candidate.bundleId, 'failed', name, message);
		return { kind: 'failed', file: name, error: message };
	}
}

/** 记下"这个包我处理过了"（重新读一遍状态，别把 apply 刚写的东西盖掉） */
async function rememberDecision(
	stateFile: string,
	bundleId: string,
	note: string,
	file: string,
	error?: string,
): Promise<void> {
	try {
		const state = await loadState(stateFile);
		// 失败次数累加：自动重试的上限看它（成功/别的结论不再累加）
		const previous = (state.incoming ?? []).filter(item => item.id === bundleId).pop();
		const attempts = note === 'failed' ? (previous?.attempts ?? 0) + 1 : previous?.attempts;
		rememberIncoming(state, {
			id: bundleId,
			at: Date.now(),
			note,
			file,
			...(error ? { error: error.slice(0, 500) } : {}),
			...(attempts ? { attempts } : {}),
		});
		await saveState(stateFile, state);
	} catch (error) {
		/**
		 * 记不下不该让已经成功的应用看起来失败，但**必须留一条线索**：
		 * 状态写不进去时同一个包会在下一个节拍（30 秒）重新被挑出来、再提示一遍 ——
		 * 日志里没有这一项，就没人解释得清「一直提示收到同一个包」。
		 */
		debugEvent('incoming.record-failed', { bundleId, note, file }, error);
	}
}

/** 一次"检查一次收到的包"的结果：给界面报账用 */
export interface IncomingSweep {
	/** 自己接下来了的（起点正好是本机当前使用的那一份完整备份） */
	applied: {
		file: string;
		written: number;
		deleted: number;
		restored: number;
		stateIdCompare: string;
		pending: number;
		/** 这一份是靠**强制回退到基准再应用**才落下的 */
		recovered?: boolean;
	}[];
	/** 要人看的：会动本机东西 / 是完整备份 / 试了失败（理由照旧） */
	review: { file: string; why: string; kind: 'needs-review' | 'failed'; full: boolean }[];
	/** 用户在确认窗里取消的（记了一笔就不再问，也不提示） */
	dismissed: string[];
	/** 起点不是本机当前使用的那一份完整备份、先搁着的（等对方按本机这份基准重新导出，或者补一份完整备份） */
	waiting: string[];
}

/**
 * **按基准**把能接上的包依次应用（0.14 起；从前是"按链条一环一环接"）。
 *
 * 判据只有一条：**包的起点 ＝ 本机现在使用的那一份完整备份**（`checkAncestor` 那条硬规矩）。
 * 一趟里可能接上好几份，两种情况：
 *
 * - **差分更新包**（送到另一份完整备份）：应用完基准就前进到它终点那份 → 接着看下一段；
 * - **更新包**（送到"最新状态"）：应用完**基准不动** —— 所以不能"应用一份就换下一个基准"，
 *   也不能在同一份基准上反复挑（同一个源头先后导的几份里，只有**最新**那一份有用，
 *   先应用旧的就等于把内容往回退一格）。
 *
 * 于是规则是：**同一份基准上，按源头分组，每个源头只取终点版本最大的那一份**；
 * 剩下的同源旧包记一笔"不用管"（这些包的内容确实过时了）。不同源头的各自都要应用 ——
 * 那装的是各自那一半改动，漏一份就丢数据。
 *
 * 每条路的安全边界（在 `handleIncoming` 里）：默认只自动应用不会动本机已有东西的更新包，
 * 碰上"要删文件 / 要覆盖本地改动"的那一份就停下报一句（其余照旧搁着）；
 * 「仅拉」的 `force` 与「双向」的 `confirm` 是**用户按方向明确选的**，不是悄悄放宽。
 */
export async function sweepIncoming(
	optionsFor: (file: string) => ApplyOptions,
	stateFile: string,
	candidates: IncomingCandidate[],
	policy: IncomingPolicy = {},
): Promise<IncomingSweep> {
	const sweep: IncomingSweep = { applied: [], review: [], dismissed: [], waiting: [] };
	const pending = [...candidates];

	// 完整备份：默认不自动应用（它可能删掉本机独有的文件）；「仅拉」开了 allowFull 才收
	for (const item of [...pending]) {
		if (item.bundle.header?.mode !== 'full') continue;
		pending.splice(pending.indexOf(item), 1);
		const outcome = await handleIncoming(optionsFor(item.bundle.file), item, policy);
		if (outcome.kind === 'dismissed') {
			sweep.dismissed.push(outcome.file);
			continue;
		}
		if (outcome.kind !== 'applied' && outcome.kind !== 'already') {
			sweep.review.push({
				file: outcome.file,
				why: outcome.kind === 'needs-review' ? outcome.why : outcome.error,
				kind: outcome.kind === 'needs-review' ? 'needs-review' : 'failed',
				full: true,
			});
		}
	}

	/** 本机现在当前的基准：只有"起点正好是它"的包收得下 */
	let cursor = (await loadState(stateFile)).bundle?.fullHash ?? null;
	/** 同一个源头里，哪一份是"最新"的那一份包（其余同源旧包本次就作废） */
	const sourceOf = (item: IncomingCandidate): string => item.bundle.header?.source?.copyId ?? item.bundleId;
	const generationOf = (item: IncomingCandidate): number => item.bundle.header?.targetGeneration ?? 0;

	// 保底上限：正常一趟就几份，卡住时别把这一拍拖住
	for (let guard = 0; guard < 64 && pending.length > 0; guard++) {
		const mine = pending.filter(item => item.bundle.header?.mode === 'changes'
			&& baselineOfBundle(item.bundle.header) === cursor);
		if (mine.length === 0) break; // 没有可以衔接的了（缺那一份完整备份，或者剩下的都是别的基准）

		const newest = new Map<string, IncomingCandidate>();
		for (const item of mine) {
			const held = newest.get(sourceOf(item));
			if (!held || generationOf(item) >= generationOf(held)) newest.set(sourceOf(item), item);
		}
		// 先应用版本小的那一份版本（内容往后走），多个源头时顺序稳定
		const chosen = [...newest.values()].sort((a, b) => generationOf(a) - generationOf(b))[0];
		if (!chosen) break;
		pending.splice(pending.indexOf(chosen), 1);

		/**
		 * 同一个源头、被它取代的那几份：**记一笔"不用管"就不再回头看了**。
		 * 不记的话每 30 秒都会重新挑到它们（基准没变，它们看着仍然可以衔接），
		 * 而这些对象的内容确实过时了 —— 更新的那一份是累积差量，把旧的说的全说了。
		 */
		for (const item of mine) {
			if (item === chosen) continue;
			// 别的源头的"最新那份内容"：留着，下一轮接着应用（那是另一台机器那一半改动）
			if (newest.get(sourceOf(item)) === item) continue;
			pending.splice(pending.indexOf(item), 1);
			await rememberDecision(stateFile, item.bundleId, 'already', path.basename(item.bundle.file));
		}

		const outcome = await handleIncoming(optionsFor(chosen.bundle.file), chosen, policy);
		if (outcome.kind === 'dismissed') {
			sweep.dismissed.push(outcome.file);
			continue;
		}
		if (outcome.kind === 'applied') {
			sweep.applied.push({
				file: outcome.file,
				written: outcome.written,
				deleted: outcome.deleted,
				restored: outcome.restored,
				stateIdCompare: outcome.stateIdCompare,
				pending: outcome.pending,
				...(outcome.recovered ? { recovered: true } : {}),
			});
			// 差分更新包会把基准推到它终点那份完整备份上；更新包不改变基准（那就接着挑别的源头）
			cursor = (await loadState(stateFile)).bundle?.fullHash ?? cursor;
			continue;
		}
		if (outcome.kind === 'already') {
			cursor = (await loadState(stateFile)).bundle?.fullHash ?? cursor;
			continue;
		}
		sweep.review.push({
			file: outcome.file,
			why: outcome.kind === 'needs-review' ? outcome.why : outcome.error,
			kind: outcome.kind === 'needs-review' ? 'needs-review' : 'failed',
			full: false,
		});
	}

	/**
	 * **起点不是本机当前使用的这一份包、但目标版本算出来一致的包**：也要能自动接。
	 *
	 * 用户报告的现场：只拉那台误改了一行，对方（只推）导了一份"从旧完整备份到最新"的恢复包；
	 * 只拉那台的起点已经被它自己导出的完整备份移走了 —— 按上面的"起点严格相等"永远挑不到它，
	 * 只能手动应用。可这份包的内容是确定的：**我现在的清单 ＋ 条目 − 删除**正好等于它头部报的
	 * 目标版本校验值（`landsOnTarget`），应用完一定变成那道状态，不会"猜着合"。
	 *
	 * 只处理目标版本一致的，最多 16 份（防御坏目录）；同一轮里按目标版本从大到小挑，
	 * 应用一份后状态变了，其余候选下一轮再算 —— 不拿旧计划硬套新状态。
	 */
	for (let guard = 0; guard < 16 && pending.length > 0; guard++) {
		const state = await loadState(stateFile);
		const candidates = pending.filter(item => item.bundle.header?.mode === 'changes'
			&& landsOnTarget(state, item.bundle.header));
		if (candidates.length === 0) break;
		const chosen = candidates.sort((a, b) => generationOf(b) - generationOf(a))[0]!;
		pending.splice(pending.indexOf(chosen), 1);

		const outcome = await handleIncoming(optionsFor(chosen.bundle.file), chosen, policy);
		if (outcome.kind === 'dismissed') {
			sweep.dismissed.push(outcome.file);
			continue;
		}
		if (outcome.kind === 'applied') {
			sweep.applied.push({
				file: outcome.file,
				written: outcome.written,
				deleted: outcome.deleted,
				restored: outcome.restored,
				stateIdCompare: outcome.stateIdCompare,
				pending: outcome.pending,
				...(outcome.recovered ? { recovered: true } : {}),
			});
			continue;
		}
		if (outcome.kind === 'already') continue;
		sweep.review.push({
			file: outcome.file,
			why: outcome.kind === 'needs-review' ? outcome.why : outcome.error,
			kind: outcome.kind === 'needs-review' ? 'needs-review' : 'failed',
			full: false,
		});
	}

	// 剩下的：起点不是本机当前使用的这一份完整备份（缺那份包，或者它已经被更新的取代了）—— 不动它
	for (const item of pending) sweep.waiting.push(path.basename(item.bundle.file));
	return sweep;
}
