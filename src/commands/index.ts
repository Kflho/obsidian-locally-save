import { Notice } from 'obsidian';
import type LocallySavePlugin from '../main';
import { debugEvent } from '../debugLog';
import {
	applyBundleAction,
	bundleLogAction,
	exportBundleAction,
	manageBundlesAction,
	previewBundleExport,
	syncNow,
} from '../ui/actions';
import { downloadNow, refreshBundlesAction, syncGitNow, uploadNow } from '../ui/git';
import { rebaselineDiffAction, baselineCopyAction, baselineHealthAction, defaultBundleDir } from '../ui/rebaseline';
import { openPeerStatus } from '../ui/status';

/**
 * 注册一条命令，并**记一笔"到底跑没跑"**（0.15.9）。
 *
 * 原因：用户报告过「REST 调 sync-now 返回 204，但什么都没发生」—— 分不清是命令没注册、
 * 回调没进来、还是进来后早退了。命令一旦进来先写 `command.run`，抛错写 `command.error`，
 * 加上 `main.onload` 那一项 `plugin.loaded`，三笔日志就能把这类"静默空转"定位到具体一步。
 */
function register(
	plugin: LocallySavePlugin,
	id: string,
	name: string,
	run: () => unknown,
): void {
	plugin.addCommand({
		id,
		name,
		// 把 promise 交回去：测试/executeCommandById 想 await 才能等到命令真的执行完毕
		callback: () => {
			debugEvent('command.run', { id });
			return (async () => {
				try {
					await run();
				} catch (error) {
					debugEvent('command.error', { id }, error);
					new Notice(`命令执行出错（${id}）。原因：${error instanceof Error ? error.message : String(error)}。`, 8000);
				}
			})();
		},
	});
}

/**
 * 命令注册。
 *
 * **命令 ID 一旦发布就是稳定接口**，改名会让用户的快捷键失效 —— 别改。
 * 所以 0.8.0 删除「同步到本地副本」通道时：
 * - `sync-now` / `sync-preview` 这两个 ID **留着，改指导出**（立即留一次 / 先预览会装什么），
 *   快捷键照旧能用，做的正好是最接近的那件事；
 * - `upload-to-copy` / `download-from-copy` 也留一版，只弹一句指路通知 ——
 *   直接删掉的话，用户的快捷键会静默失效，他只会觉得"插件坏了"。
 */
export function registerCommands(plugin: LocallySavePlugin): void {
	register(plugin, 'sync-now', '立即同步（导出、推送与拉取）', () => syncNow(plugin));
	register(plugin, 'sync-preview', '预览本次导出的内容', () => previewBundleExport(plugin));

	// 后面两条是 0.8.0 删除的副本通道留下的 ID：**ID 不变**（用户的快捷键仍然使用这些对象），
	// 现在接到 git 远程仓库的"推 / 拉"上 —— 语义正好是当年那两个方向。
	register(plugin, 'upload-to-copy', '推送本电脑的改动', () => uploadNow(plugin));
	register(plugin, 'download-from-copy', '拉取其他电脑的改动', () => downloadNow(plugin));

	register(plugin, 'export-bundle', '导出同步包…', () => exportBundleAction(plugin));
	register(plugin, 'apply-bundle', '打开同步包并应用…', () => applyBundleAction(plugin));
	register(plugin, 'manage-bundles', '管理同步包…', () => manageBundlesAction(plugin));
	register(plugin, 'bundle-log', '同步包更新记录…', () => bundleLogAction(plugin));
	register(plugin, 'git-sync', '与 Git 远程同步一次', () => syncGitNow(plugin, { manual: true }));
	register(plugin, 'refresh-bundles', '刷新同步包（丢弃本地未推送的提交，与远程仓库对齐）', () =>
		refreshBundlesAction(plugin));
	register(plugin, 'sync-status', '查看各台电脑同步状态…', () =>
		openPeerStatus(plugin, () => { void syncGitNow(plugin, { manual: true }); }));
	// 换基准之后：还仍使用旧的完整备份的电脑靠这一份差分更新包一次变成新基准
	register(plugin, 'export-rebaseline-diff', '导出换完整备份的差分更新包…', () =>
		rebaselineDiffAction(plugin.app, plugin, defaultBundleDir(plugin)));
	// 应用差分更新包之后本机没有这个基准的包文件：补一份（自动接收那种方式已经自动做，这里手动补漏）
	register(plugin, 'copy-baseline-bundle', '导出当前库的完整备份…', () =>
		baselineCopyAction(plugin));
	// 换过几次基准之后"到底哪份一致"：本机基准 / 盘上的完整备份 / 各台电脑报的基准
	register(plugin, 'check-baseline', '检查本电脑与其他电脑的完整备份…', () =>
		baselineHealthAction(plugin.app, plugin, defaultBundleDir(plugin)));

	// 这条不受总开关限制 —— 它就是用来把插件重新打开的
	register(plugin, 'toggle-enabled', '启用 / 停用插件', async () => {
		const enabled = !plugin.settings.enabled;
		plugin.settings.enabled = enabled;
		await plugin.saveSettings();
		new Notice(enabled ? '插件已启用' : '插件已停用');
	});
}
