import { Modal, Notice, Setting } from 'obsidian';
import type { App } from 'obsidian';
import type LocallySavePlugin from '../main';
import { baselineResetHint, executeBundlePlan, isDestructivePlan, planBundleApply, recoverToBaselineAndApply, shouldParkLocalChanges } from '../bundle/apply';
import type { ApplyOptions, ApplyPlan } from '../bundle/apply';
import { describeStateId, describeExportRange, describeExportStart } from '../bundle/log';
import { exportBundle, parkLocalChangesFor, plannedExportModes } from '../bundle/export';
import { anchorOptions, listFullAnchorsSync } from '../bundle/anchor';
import type { AnchorRef, LatestInfo } from '../bundle/anchor';
import { bundleBaseDir, bundleDirForMode } from '../bundle/paths';
import type { BundleMode } from '../bundle/paths';
import { loadStateSync } from '../sync/state';
import { anchorFingerprintOf, coerceAnchorFingerprint } from '../settings/model';
import type { DropdownComponent, TextComponent, ToggleComponent } from 'obsidian';
import { BundleListView } from './bundle-list';
import { renderShelfTools } from './shelf-tools';
import { pickBundleFromDrop } from './drop';
import { syncGitNow } from './git';
import { ensureLocalBaselineBundle, runRebaselineDiffs } from './rebaseline';
import { refreshStatusBar } from './status';
import { focusWindow, markDestructive, setupModal } from './modal-layout';
import { formatBytes, formatDuration, formatTime } from '../utils/format';

/** 确认框里最多列多少个会被删的文件 */
const MAX_ROWS = 200;
/** 报告里"包里点名了哪些文件"最多列几条 */
const MAX_LISTED = 50;

/** 导出 / 应用同步包的两个标签 */
type BundleModalMode = 'apply' | 'export';

interface ExportPreset {
	/** 导出更新包；不传就保留当前勾选 */
	wantChanges?: boolean;
	/** 导出完整备份；不传就保留当前勾选 */
	wantFull?: boolean;
}

export interface BundleModalOptions extends ExportPreset {
	/** 默认打开哪个标签：命令、拖放与协议各自从对应的那一页进入 */
	initialMode?: BundleModalMode;
	/** 带进来的 .lsave 路径：打开后直接检查它 */
	initialPath?: string;
}

/**
 * 同步包窗口：**应用与导出合并在一个界面**。
 *
 * 两个动作共用的东西只画一份：同步包文件夹、包列表（含回收站）、远程仓库工具与底部按钮。
 * 顶部两个标签只切换各自专属的控件：
 * - 应用：拖放区、包文件路径、严格同步说明与检查报告；
 * - 导出：导出内容开关、更新包起点 / 终点与写入位置。
 *
 * 列表每一行都能直接点「应用」—— 在导出页删完旧包、或刚导完一个包，不用换窗口。
 */
export class BundleModal extends Modal {
	private plugin: LocallySavePlugin;
	private mode: BundleModalMode;
	/** 共享：同步包文件夹（默认来自设置，窗口里可临时改） */
	private dir: string;
	private defaultDir: string;
	// ---------------------------------------------------------- 导出
	/** 两个**独立**的选项：可以都要（顺序见 plannedExportModes：先完整、后更新） */
	private wantChanges = true;
	private wantFull = false;
	/**
	 * 更新包的起点与终点（`''` ＝ 最新，其余是**基准校验值**）。
	 *
	 * 与设置里那两个下拉是**同一项设置**：这里改了会记住（设置面板里也变了）——
	 * "给哪台机器导"是件延续的事，今天选的起点，明天自动导出时也该照它算。
	 */
	private fromState: string;
	private toState: string;
	private fromDropdown: DropdownComponent | null = null;
	private toDropdown: DropdownComponent | null = null;
	private changesToggle: ToggleComponent | null = null;
	private fullToggle: ToggleComponent | null = null;
	private exportPanelEl!: HTMLElement;
	private whereEl!: HTMLElement;
	private statusEl!: HTMLElement;
	// ---------------------------------------------------------- 应用
	/** 跟列表里选中的包对应；拖进来的包也一样 */
	private current: string | null = null;
	private plan: ApplyPlan | null = null;
	private pathInput: TextComponent | null = null;
	/** 拖放的监听：Modal 不继承 Component，得自己挂、自己摘 */
	private dropHost: HTMLElement | null = null;
	private dropBindings: { name: string; handler: (event: Event) => void }[] = [];
	/** 包列表：应用与导出共用同一个 */
	private list: BundleListView | null = null;
	private reportEl!: HTMLElement;
	private primaryButton: {
		setButtonText(text: string): unknown;
		setDisabled(disabled: boolean): unknown;
	} | null = null;
	private applyTab: HTMLElement | null = null;
	private exportTab: HTMLElement | null = null;
	private applyPanelEl!: HTMLElement;

	constructor(app: App, plugin: LocallySavePlugin, options: BundleModalOptions = {}) {
		super(app);
		this.plugin = plugin;
		this.mode = options.initialMode ?? 'apply';
		// 只显示"用户自己填的"；留空就是留空，别把默认值预先写入 ——
		// 那样用户一删就变成"没填路径"，还得自己猜默认在哪儿
		this.dir = plugin.settings.bundleDir.trim();
		this.defaultDir = bundleBaseDir(plugin.settings);
		this.fromState = coerceAnchorFingerprint(plugin.settings.changesFromState);
		this.toState = coerceAnchorFingerprint(plugin.settings.changesToState);
		// 允许调用方预置勾选（比如"基准不一致 → 导一份完整备份发过去"那种方式）
		if (options.wantChanges !== undefined) this.wantChanges = options.wantChanges;
		if (options.wantFull !== undefined) this.wantFull = options.wantFull;
		// 拖进来的包（或命令带过来的路径）：打开就直接检查它
		this.current = options.initialPath?.trim() ? options.initialPath.trim() : null;
	}

	/** 此刻实际要用的根目录：在这个窗口里改过就用改的，否则就是设置里那个 */
	private effectiveDir(): string {
		return bundleBaseDir({ ...this.plugin.settings, bundleDir: this.dir });
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		setupModal(this);
		// 双击 .lsave 进来的：Obsidian 可能还在别的窗口后面 —— 把它叫到前台，
		// 别让"点了没反应"。**不动窗口大小**（插件不该替用户决定窗口多大）
		if (this.mode === 'apply') focusWindow();
		contentEl.createEl('h2', { text: '同步包' });
		contentEl.createEl('p', {
			text: '导出或应用 .lsave 同步包。同步包文件夹、包列表与回收站由两个标签共用。',
			cls: 'locally-save-hint',
		});

		this.renderTabs(contentEl);

		// ---------------------------------------------------------- 共用：同步包文件夹
		new Setting(contentEl)
			.setName('同步包文件夹')
			.setDesc('同步包文件夹默认取自设置，在这里修改只影响本次导出与列表。')
			.addText(text => text
				.setPlaceholder(this.defaultDir || '先在设置中填写「同步包文件夹」')
				.setValue(this.dir)
				.onChange(value => {
					this.dir = value.trim();
					this.renderWhere();
					// 换了目录 → 可选的"状态"（＝那个目录里的完整备份）也跟着换
					this.fillStateOptions();
					this.list?.schedule();
				}))
			.addExtraButton(button => button
				.setIcon('refresh-cw')
				.setTooltip('重新列出')
				.onClick(() => { void this.list?.refresh(); }));

		// ---------------------------------------------------------- 应用标签的控件
		this.applyPanelEl = contentEl.createDiv({ cls: 'locally-save-panel' });
		const dropZone = this.applyPanelEl.createDiv({ cls: 'locally-save-drop' });
		dropZone.createSpan({ text: '把 .lsave 文件拖入窗口' });
		dropZone.createSpan({ text: '或使用「包文件路径」选择文件', cls: 'locally-save-drop-sub' });
		this.wireDropTarget(contentEl, dropZone);

		new Setting(this.applyPanelEl)
			.setName('包文件路径')
			.setDesc('也可以粘贴包文件的完整路径。')
			.addText(text => {
				this.pathInput = text;
				text
					.setPlaceholder('我的笔记-更新-第32版到第37版.lsave')
					.onChange(value => {
						const path = value.trim();
						if (path) void this.select(path);
					});
			});

		// ---------------------------------------------------------- 应用方式说明
		// **没有可选项**（0.11 起）：完整备份与更新包都走严格同步 ——
		// "应用完这个仓库就是包里的内容"是唯一一条能保证两边内容校验值立即一致的语义。
		this.applyPanelEl.createEl('p', {
			text: '应用方式：严格同步。包里的文件覆盖本电脑同名文件；本电脑多出的文件移到回收站；应用后仓库内容与包一致。',
			cls: 'locally-save-hint',
		});

		// ---------------------------------------------------------- 导出标签的控件
		this.exportPanelEl = contentEl.createDiv({ cls: 'locally-save-panel' });

		// 两个独立选项，不是互斥的：都要就都勾上（导出时**先导完整备份、再导更新包**）
		new Setting(this.exportPanelEl)
			.setName('导出更新包')
			.setDesc('只导出自上次完整备份以来改动的文件。其他电脑使用同一份完整备份时，可以直接应用。')
			.addToggle(toggle => {
				this.changesToggle = toggle;
				toggle
					.setValue(this.wantChanges)
					.onChange(value => {
						this.wantChanges = value;
						this.renderWhere();
					});
			});

		new Setting(this.exportPanelEl)
			.setName('导出完整备份')
			.setDesc('导出整个仓库，并作为之后更新包的起点。文件较大，每次都会重新生成。')
			.addToggle(toggle => {
				this.fullToggle = toggle;
				toggle
					.setValue(this.wantFull)
					.onChange(value => {
						this.wantFull = value;
						this.renderWhere();
					});
			});

		// 两个下拉的选项＝那个目录里的完整备份（外加「最新」）。与设置里那两个是同一项设置：改了会记住。
		new Setting(this.exportPanelEl)
			.setName('更新包起点')
			.setDesc('更新包起点默认从本电脑当前使用的完整备份算起。其他电脑仍在使用更早的完整备份时，选择其他电脑当前使用的完整备份。')
			.addDropdown(dropdown => {
				this.fromDropdown = dropdown;
				dropdown.onChange(value => {
					this.fromState = value;
					void this.persistStates();
					this.renderWhere();
				});
			});

		new Setting(this.exportPanelEl)
			.setName('更新包终点')
			.setDesc('默认导出到当前仓库。选择一份完整备份时，只导出到这份为止，内容取自它。')
			.addDropdown(dropdown => {
				this.toDropdown = dropdown;
				dropdown.onChange(value => {
					this.toState = value;
					void this.persistStates();
					this.renderWhere();
				});
			});

		this.fillStateOptions();
		this.whereEl = this.exportPanelEl.createEl('p', { cls: 'locally-save-hint' });
		this.statusEl = this.exportPanelEl.createEl('p', { cls: 'locally-save-hint' });
		this.renderWhere();

		// ---------------------------------------------------------- 共用：包列表
		this.list = new BundleListView(this.plugin, contentEl, {
			baseDir: () => this.effectiveDir(),
			actionLabel: '应用',
			onAction: item => {
				// 在导出页也能直接应用某一行的包：先切到应用标签，报告才看得见
				this.setMode('apply');
				void this.selectThenApply(item.file);
			},
			onSelect: item => {
				if (this.mode === 'apply') void this.select(item.file);
			},
			// 选中的包被移走了：报告留着只会让人以为它还在，清掉并说明一句
			onRemove: file => {
				if (this.current !== file) return;
				this.current = null;
				this.plan = null;
				this.refreshPrimary();
				this.reportEl.setText('选中的同步包已移入回收站，请重新选择。');
			},
			// 回收站那一行也显示：在这里删掉的包，得能在这儿看见、也能在这儿清掉
			showTrash: true,
			// 「本机现在基于第几代、内容校验值是什么」：判断"这个包该不该应用"要拿它跟包里的编号对
			showPosition: true,
			emptyText: '同步包文件夹里没有 .lsave 文件。',
		});
		this.reportEl = contentEl.createDiv({ cls: 'locally-save-report' });
		this.reportEl.setText('先选择一个同步包。选择后这里会显示应用结果，包括新增、覆盖与删除的文件。');

		// 远程仓库那两个动作（刷新包 / 合并相邻的更新包）共用一套
		renderShelfTools(contentEl, this.app, this.plugin, () => this.effectiveDir(), () => {
			void this.list?.refresh();
		});

		new Setting(contentEl)
			.addButton(button => {
				this.primaryButton = button
					.setButtonText(this.mode === 'apply' ? '应用' : '导出')
					.setCta()
					.setDisabled(this.mode === 'apply' && this.plan === null)
					.onClick(() => {
						if (this.mode === 'apply') void this.apply();
						else void this.run();
					});
				return button;
			})
			.addButton(button => button
				.setButtonText('关闭')
				.onClick(() => this.close()));

		this.updateModeUi();
		void this.list.refresh();

		// 拖进来的 / 命令带过来的包：先写入输入框（让人看清是哪个文件），再直接检查
		if (this.current) {
			this.pathInput?.setValue(this.current);
			this.list.markSelected(this.current);
			void this.select(this.current);
		}
	}

	/** 顶部两个标签：应用与导出各一页，下面共用同一个文件夹与列表 */
	private renderTabs(parent: HTMLElement): void {
		const bar = parent.createDiv({ cls: 'locally-save-tabs' });
		const add = (mode: BundleModalMode, label: string): HTMLElement => {
			const button = bar.createEl('button', { text: label, cls: 'locally-save-tab' });
			button.addEventListener('click', () => { this.setMode(mode); });
			return button;
		};
		this.applyTab = add('apply', '应用同步包');
		this.exportTab = add('export', '导出同步包');
	}

	/** 切标签：只换各自专属的控件与底部主按钮，列表与文件夹保持原样 */
	private setMode(mode: BundleModalMode): void {
		this.mode = mode;
		this.updateModeUi();
	}

	private updateModeUi(): void {
		this.applyPanelEl?.toggleClass('is-hidden', this.mode !== 'apply');
		this.exportPanelEl?.toggleClass('is-hidden', this.mode !== 'export');
		this.reportEl?.toggleClass('is-hidden', this.mode !== 'apply');
		this.applyTab?.toggleClass('is-active', this.mode === 'apply');
		this.exportTab?.toggleClass('is-active', this.mode === 'export');
		this.refreshPrimary();
	}

	/** 底部主按钮跟着标签走：应用要有算好的报告才亮，导出随时可点 */
	private refreshPrimary(): void {
		if (!this.primaryButton) return;
		if (this.mode === 'apply') {
			this.primaryButton.setButtonText('应用');
			this.primaryButton.setDisabled(this.plan === null);
		} else {
			this.primaryButton.setButtonText('导出');
			this.primaryButton.setDisabled(false);
		}
	}

	/** 从应用报告里的"导出一份完整备份发过去"跳回本窗口的导出标签 */
	private showExportTab(options: ExportPreset = {}): void {
		if (options.wantChanges !== undefined) {
			this.wantChanges = options.wantChanges;
			this.changesToggle?.setValue(this.wantChanges);
		}
		if (options.wantFull !== undefined) {
			this.wantFull = options.wantFull;
			this.fullToggle?.setValue(this.wantFull);
		}
		this.setMode('export');
		this.renderWhere();
	}

	onClose(): void {
		this.unwireDropTarget();
		this.plugin.reportProgress(null);
		this.contentEl.empty();
	}

	/**
	 * 把"本地有哪些状态"写入两个下拉：**有几份完整备份就有几个状态**，外加「最新」。
	 *
	 * 0.14 起候选**只有完整备份**（`listFullAnchorsSync`）：更新包只有"完整备份 → 另一份完整备份"
	 * 与"完整备份 → 最新状态"两种，任何一端都不是"链条上的某个中间点"
	 * （那种点随链条模型一起删掉了，见 `docs/reference_docs/technical_solution_docs/只有完整备份才算基准-实施计划.md`）。
	 *
	 * 用同步那套读法（设置面板里那两个下拉也是它），立即就能列出来 ——
	 * 在窗口里换了包目录也会重新列一遍。读不出来时至少留着「最新」，
	 * 真的选了找不到的状态，导出时引擎会明确报错并列出"现在有哪些"。
	 */
	private fillStateOptions(): void {
		let anchors: AnchorRef[] = [];
		let latest: LatestInfo = { generation: null, hash: null, file: null };
		try {
			const state = loadStateSync(this.plugin.stateFile());
			anchors = listFullAnchorsSync(this.effectiveDir(), state.lineage);
			latest = {
				generation: state.bundle?.fullGeneration ?? null,
				hash: state.bundle?.fullHash ?? null,
				file: state.bundle?.fullFile ?? null,
			};
		} catch {
			// 状态文件读不到 / 目录不存在：剩下「最新」那一项，导出时再说
		}
		const fill = (dropdown: DropdownComponent | null, end: 'from' | 'to', value: string): void => {
			// 测试替身里没有真的 select（只需要能运行）
			if (!dropdown?.selectEl) return;
			const options = anchorOptions(anchors, end, latest);
			dropdown.selectEl.empty();
			dropdown.addOptions(options);
			// 选中的那份包已经不在目录里了：照样列出来并标一下 ——
			// 悄悄跳回「最新」的话，用户会以为选的还是那份内容
			if (value !== '' && !(value in options)) {
				dropdown.addOption(value, `完整备份 ${value}（这个目录里找不到这一个完整备份）`);
			}
			dropdown.setValue(value);
		};
		fill(this.fromDropdown, 'from', this.fromState);
		fill(this.toDropdown, 'to', this.toState);
	}

	/** 这两个选择**写回设置**：导出（含自动导出）以后都按它算 */
	private async persistStates(): Promise<void> {
		this.plugin.settings.changesFromState = this.fromState;
		this.plugin.settings.changesToState = this.toState;
		try {
			await this.plugin.saveSettings();
		} catch (error) {
			new Notice(`没记住这次的「从哪个状态 / 到哪个状态」选择：${describe(error)}`, 8000);
		}
	}

	/** 本电脑当前使用的这一份完整备份是第几代（`state.bundle`）：默认起点就是它，还没有时返回 null */
	private mineGeneration(): number | null {
		try {
			const state = loadStateSync(this.plugin.stateFile());
			return state.bundle?.fullGeneration ?? null;
		} catch {
			// 状态文件读不到：当成"还没有起点"，导出时引擎会如实报错
			return null;
		}
	}

	/** 选中的那一份完整备份，找不到就是 null —— 只用来显示第几代 */
	private pickedAnchor(fingerprint: string): AnchorRef | null {
		if (fingerprint === '') return null;
		try {
			const state = loadStateSync(this.plugin.stateFile());
			const refs = listFullAnchorsSync(this.effectiveDir(), state.lineage);
			return refs.find(anchor => anchor.hash === fingerprint) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * 这次更新包「从哪一份到哪一份」那句话（没勾更新包时不显示）。
	 *
	 * 0.14 起起点只有两种：**本机当前使用的那一份完整备份**（默认），或者你在这个窗口里明确选的那一份；
	 * 终点默认是**最新**（当前仓库），也可以是另一份完整备份（那样导的是"完整备份 → 完整备份"的差分更新包，
	 * 内容取自那份包，不是你现在的仓库）。没有"接在这条线的最新点后面"这回事了。
	 */
	private describeRange(): string {
		if (!this.wantChanges) return '';
		const to = this.pickedAnchor(this.toState);
		const toText = this.toState === ''
			? '当前仓库'
			: `第 ${to?.generation ?? '?'} 版`;
		/** 终点选了另一份完整备份时说明内容来源 */
		const tail = this.toState === '' ? '' : '，内容取自这份完整备份';
		if (this.fromState === '') {
			const generation = this.mineGeneration();
			if (generation === null) {
				return '本次还不能导出更新包：更新包必须从一份完整备份算起。请先导出一份完整备份。';
			}
			return `本次导出：第 ${generation} 版 → ${toText}（起点为本电脑当前使用的完整备份${tail}）`;
		}
		const from = this.pickedAnchor(this.fromState);
		const fromText = `第 ${from?.generation ?? '?'} 版`;
		return `本次导出：${fromText} → ${toText}（起点为你选择的完整备份${tail}）`;
	}

	/** 显示本次导出的目标文件夹与版本范围 */
	private renderWhere(): void {
		const modes = this.wantedModes();
		const base = this.effectiveDir();
		if (!base) {
			this.whereEl.setText('还没有选择同步包文件夹。请在设置中填写，或在这里输入一个路径。');
			return;
		}
		if (modes.length === 0) {
			this.whereEl.setText('还没有勾选导出内容。请至少勾选「更新包」或「完整备份」。');
			return;
		}
		const targets = modes
			.map(mode => {
				const folder = bundleDirForMode(base, mode).split(/[\\/]/).pop() ?? '';
				return `${mode === 'full' ? '完整备份' : '更新包'}（${folder} 文件夹）`;
			})
			.join('、');
		const range = this.describeRange();
		this.whereEl.setText(`写入位置：${targets}${range ? ` · ${range}` : ''}`);
		this.whereEl.setAttribute('title', modes.map(mode => bundleDirForMode(base, mode)).join('\n'));
	}

	/** 勾了哪几种，以及导出顺序：**先完整备份、后更新包**（见 plannedExportModes） */
	private wantedModes(): BundleMode[] {
		return plannedExportModes({ changes: this.wantChanges, full: this.wantFull });
	}

	private async run(): Promise<void> {
		// 这个窗口里没填就用设置里那个，不是"没填路径"
		const outDir = this.effectiveDir();
		if (!outDir) {
			new Notice('尚未确定位置：请先在设置中填写「同步包文件夹」，或在此填写一个');
			return;
		}
		const modes = this.wantedModes();
		if (modes.length === 0) {
			new Notice('请至少选择一项：更新包或完整备份');
			return;
		}
		if (this.plugin.bundleBusy || this.plugin.gitBusy || this.plugin.incomingBusy) {
			new Notice('上一次导出或同步尚未完成');
			return;
		}
		/**
		 * **占住"正在写包"这把锁**（0.18.3）：手动导出过去不占，后台那次 git 同步可以正好
		 * 在它写包的时候跑。`writeBundle` 是**直接写最终路径**的，同步里的 `git add -A`
		 * 会把写到一半的包提交上去 —— 对端拉到就是一个坏包，而且会一直躺在远程仓库上。
		 * 自动导出（`exportBundlesNow`）一直占着这把锁，手动这种方式补齐。
		 */
		this.plugin.bundleBusy = true;
		try {
			await this.runExport(modes, outDir);
		} finally {
			this.plugin.bundleBusy = false;
		}
	}

	/** 真的写包（`run` 负责校验、占锁） */
	private async runExport(modes: BundleMode[], outDir: string): Promise<void> {
		const notes: string[] = [];
		let anySuccess = false;
		/** 导出的更新包（变大了要问"要不要换基准"） */
		/** 这一轮已经导出来的包：导完整备份时别把它们当成"被取代的旧包"清掉 */
		const written: string[] = [];
		/** 这一轮导过完整备份了（紧随其后的更新包必然是空的） */
		let fullWritten = false;

		for (const mode of modes) {
			const label = mode === 'full' ? '完整备份' : '更新包';
			this.statusEl.setText(`正在导出${label}…`);
			// 一种失败不影响另一种：第一次用的人往往两个都勾，而"更新包"会因为
			// 还没有基准而失败 —— 不该把"完整备份"也一起带崩
			try {
				const outcome = await exportBundle({
					settings: this.plugin.settings,
					log: this.plugin.log,
					vaultRoot: this.plugin.vaultRoot(),
					vaultName: this.plugin.vaultName(),
					stateFile: this.plugin.stateFile(),
					mode,
					outDir,
					configDir: this.plugin.configDir(),
					// 这个窗口里选的那两个状态（设置里也一起改了，但这里显式传一遍最稳）
					baseFingerprint: anchorFingerprintOf(this.fromState),
					toFingerprint: anchorFingerprintOf(this.toState),
					keepPaths: written,
					onProgress: (done, total, file) => this.plugin.reportProgress({
						done,
						total,
						path: file,
						label: '导出中',
					}),
				});
				this.plugin.reportProgress(null);

				if (!outcome.file) {
					// 没生成时把原因说清：两个都勾时更新包必然是空的（完整备份刚导过，
					// 它自己就是最新基准）；差分更新包则可能是"这一份已经导过了"
					notes.push(`${label}没有生成：${outcome.reason ?? '没有需要导出的内容'}`
						+ (mode === 'changes' && fullWritten && outcome.anchor?.checkpoint !== true
							? '（刚导出的完整备份已包含全部内容，更新包自然是空的）'
							: ''));
					continue;
				}
				written.push(outcome.file);
				if (mode === 'full') fullWritten = true;
				anySuccess = true;
				/**
				 * 完整备份不提交到 Git：导出之后同时给**还仍使用旧的完整备份**的那几台各导一份差分更新包
				 * （一台都没上报过就什么都不做 —— 那种情况本来就把完整备份整份复制过去）。
				 * 得在算下一种包之前跑：`keepPaths` 才不会把刚生成的差分更新包当成被取代的旧包。
				 */
				if (mode === 'full') {
					const detail = await runRebaselineDiffs(this.plugin, outDir);
					if (detail) notes.push(detail);
				}
				// 别的机器发来的更新包要留着（那是它那一半改动，删了就丢），
				// 这些包本来就要保留，如实列出来
				const keptNote = outcome.keptChanges.length > 0
					? `；changes 里另有 ${outcome.keptChanges.length} 个包保留（`
						+ `${[...new Set(outcome.keptChanges.map(item => item.why))].join('；')}）`
					: '';
				// 起点平时就是本机当前使用的那份完整备份：说明一句，用户拿着那个号就能跟对方手里的对上
				const startNote = describeExportStart(outcome.anchor?.start);
				notes.push(
					`${label}：${outcome.entryCount} 个文件、${outcome.dirCount} 个文件夹`
					+ (outcome.moveCount > 0 ? `、${outcome.moveCount} 处移动/改名` : '')
					+ (outcome.emptyDirCount > 0 ? `（其中 ${outcome.emptyDirCount} 个是空文件夹）` : '')
					+ `，${formatBytes(outcome.payloadBytes)}（${formatDuration(outcome.durationMs)}）`
					+ `${describeExportRange(outcome)}${startNote ? `，${startNote}` : ''}`
					+ `。位置：${outcome.file}`
					+ (outcome.superseded.length > 0
						? `；清掉 ${outcome.superseded.length} 个被它取代的旧更新包`
						: '')
					+ (outcome.retired.length > 0
						? `；${outcome.retired.length} 个包的起点已经没人站了，移到了回收站`
						: '')
					+ keptNote,
				);
				// 「该立新完整备份了」：引擎按这一份自起点以来要搬的字节数算好，到阈值才给一句
				if (outcome.advice) notes.push(outcome.advice);
			} catch (error) {
				this.plugin.reportProgress(null);
				const message = describe(error);
				notes.push(`${label}失败。原因：${message}`);
				this.plugin.log.error(`导出${label}失败`, error);
			}
		}

		this.statusEl.setText(notes.join('；'));
		await this.list?.refresh();
		if (!anySuccess) return;
		new Notice('导出完成', 5000);
		/**
		 * **不关这个窗口**（用户要的）。
		 *
		 * 包刚导出来，接下来十有八九就是"对它做点什么"：打开所在文件夹、复制路径复制走、
		 * 觉得不对移到回收站、或者彻底删掉重新导出。列表就在下面，一行行都有这些按钮 ——
		 * 以前一导完就关窗，用户还得重新打开一遍、再找那个刚生成的包。
		 * 要接着再导一份（比如完整备份 + 更新包分两次参数导）也直接点「导出」。
		 */
		if (written.length > 0) this.list?.markSelected(written[written.length - 1] as string);
	}

	/** 选中一个包：只读地算一遍，把报告画出来 */
	private async select(file: string): Promise<void> {
		this.current = file;
		this.pathInput?.setValue(file);
		// 高亮同步到列表上（拖进来 / 粘路径进来的包不在"点一行"这种方式上）
		this.list?.markSelected(file);
		this.plan = null;
		this.refreshPrimary();
		this.reportEl.empty();
		this.reportEl.setText('正在检查这个包…');
		await this.replan();
	}

	/**
	 * **一步到底**：行内那个「应用…」按钮 → 先算一遍（报告留在窗口里），能算出来就直接应用。
	 *
	 * 会删文件 / 覆盖本地改动的那种仍然会弹确认框（`apply()` 里的 `isDestructivePlan` 那道闸），
	 * 所以少点一下不等于少检查一次。
	 */
	private async selectThenApply(file: string): Promise<void> {
		await this.select(file);
		if (!this.plan) return; // 算不出来：窗口里已经写着原因与保底按钮
		await this.apply();
	}

	/**
	 * 把整个对话框变成放置目标（拖到哪儿都行），拖着东西悬在上面时高亮那个提示框。
	 *
	 * Modal 并不继承 Component（见 obsidian.d.ts），所以没有 registerDomEvent，
	 * 用原生监听、并在关闭时自己移除。
	 *
	 * `dragover` 必须 preventDefault，否则浏览器根本不会派发 drop —— 拖放最常见的问题。
	 */
	private wireDropTarget(container: HTMLElement, dropZone: HTMLElement): void {
		this.dropHost = container;
		const bind = (name: string, handler: (event: Event) => void) => {
			container.addEventListener(name, handler);
			this.dropBindings.push({ name, handler });
		};

		bind('dragover', (event: Event) => {
			event.preventDefault();
			dropZone.addClass('is-over');
		});
		bind('dragleave', () => dropZone.removeClass('is-over'));
		bind('drop', (event: Event) => {
			event.preventDefault();
			dropZone.removeClass('is-over');
			this.handleDrop(event as DragEvent);
		});
	}

	private unwireDropTarget(): void {
		if (!this.dropHost) return;
		for (const { name, handler } of this.dropBindings) this.dropHost.removeEventListener(name, handler);
		this.dropBindings = [];
		this.dropHost = null;
	}

	/** 拖进来的文件：能识别出路径就当作"用户填了这个路径" */
	private handleDrop(event: DragEvent): void {
		const files = event.dataTransfer?.files;
		const { path, error } = pickBundleFromDrop(files as unknown as ArrayLike<{ name: string; path?: string }>);
		if (!path) {
			if (error) new Notice(error, 9000);
			return;
		}
		// 同步更新输入框：让用户看清"拖进来的到底是哪个文件"
		this.setMode('apply');
		this.pathInput?.setValue(path);
		void this.select(path);
	}

	/**
	 * 重新算一遍（换包、换目录都走这里）。
	 *
	 * **只算不写**：算完把报告画出来，用户看过才点「应用」。
	 * 应用方式固定严格同步（`strictness: 'mirror'`）：包的类型这会儿才知道，
	 * 但两种类型使用同一套语义 —— 应用完仓库就是包送到的状态。
	 */
	/**
	 * 应用这个包要的参数（只算 / 真应用两处共用，免得"报告按只拉算、执行按双向跑"）。
	 *
	 * **只拉不推**时多带三样：`alignToPeer`（目标是对方那一点）、`bundleDir`
	 * （恢复本机误改时要找到基准完整备份）、`receiveOnly`（本机没有要回传的那一半 ——
	 * 完整备份走完全镜像，`alignToPeer` 对它不生效，得靠这个标记把 "欠账" 记成 0）。
	 * 其余方向保持普通语义：本机改动是我这一半。
	 */
	private optionsFor(file: string): ApplyOptions {
		const receiveOnly = this.receiveOnly();
		return {
			settings: this.plugin.settings,
			log: this.plugin.log,
			vaultRoot: this.plugin.vaultRoot(),
			stateFile: this.plugin.stateFile(),
			file,
			configDir: this.plugin.configDir(),
			bundleDir: bundleBaseDir(this.plugin.settings),
			strictness: 'mirror',
			...(receiveOnly ? { alignToPeer: true, receiveOnly: true } : {}),
		};
	}

	/** 这台机器是不是「仅拉」（只收不发）：这个方向一个包都不写 */
	private receiveOnly(): boolean {
		return this.plugin.settings.gitEnabled && this.plugin.settings.syncDirection === 'download';
	}

	private async replan(): Promise<void> {
		const file = this.current;
		if (!file) return;
		this.plan = null;
		this.refreshPrimary();
		try {
			const plan = await planBundleApply(this.optionsFor(file));
			this.plan = plan;
			this.renderReport(plan);
			this.refreshPrimary();
		} catch (error) {
			this.reportEl.empty();
			this.reportEl.setText(`无法打开该同步包。原因：${describe(error)}。`);
			/**
			 * **保底**：算不出计划（本机被改乱 / 移动的源缺了 / 目标被占…）时不要只剩一句报错。
			 * 有基准完整备份 + 这份包，信息就是全的：强制回退到基准、再应用一遍一定能落
			 * （`recoverToBaselineAndApply`）。完整备份不在本机时它自己会报错并指路。
			 *
			 * **"包的起点在本机、但无法应用"**（0.16.1）走另一个按钮：那份完整备份就在包目录里，
			 * 按它镜像对齐再应用（`baselineOverride`）—— 现场是"我记的基准是老遗留，
			 * 包里写的那个起点才是对的"。
			 */
			this.refreshPrimary();
			const hint = baselineResetHint(error);
			if (hint) {
				const tip = this.reportEl.createEl('p', {
					text: `这份更新包从第 ${hint.generation ?? '?'} 版那份完整备份出发，这份完整备份就在本电脑（${hint.file.split(/[\\/]/).pop() ?? hint.file}）：`
						+ `${hint.reason}。按它镜像对齐再应用，会把仓库整到那份副本上（本电脑多出来的进回收目录，能恢复）。`,
				});
				tip.addClass('locally-save-hint');
				const align = this.reportEl.createEl('button', { text: `按第 ${hint.generation ?? '?'} 版镜像对齐再应用` });
				align.addEventListener('click', () => { void this.forceRecover(file, hint.file); });
			}
			const button = this.reportEl.createEl('button', { text: '回退到完整备份后重新应用' });
			button.addEventListener('click', () => { void this.forceRecover(file); });
		}
	}

	/**
	 * 打不开 / 不一致时的保底入口：强制回退到基准完整备份，再把这一份应用一遍。
	 *
	 * 这是用户拍板的路线："有完整备份和对应更新包，信息就是全的，不管本机怎么改过都要能成功。"
	 *
	 * `baselineFile` 传了就是**按包声明的那份起点**对齐（界面上那个「按第 N 版镜像对齐」按钮），
	 * 不传就是"我记的那份内容"（老行为）。
	 */
	private async forceRecover(file: string, baselineFile?: string): Promise<void> {
		this.reportEl.empty();
		this.reportEl.setText(baselineFile
			? '正在按包里声明的那份起点镜像对齐，再把这一份应用一遍…'
			: '正在强制回退到完整备份，再把这一份应用一遍…');
		this.plugin.reportProgress({ done: 0, total: 0, path: '', label: '应用中' });
		try {
			const again = await recoverToBaselineAndApply({
				...this.optionsFor(file),
				...(baselineFile ? { baselineOverride: { file: baselineFile } } : {}),
			});
			this.plugin.reportProgress(null);
			await refreshStatusBar(this.plugin);
			const matched = again.result.recovered?.matched === true;
			new Notice(
				`已强制回退到第 ${again.baselineGeneration ?? '?'} 版完整备份再应用 · `
					+ `${matched ? '现在与包里那一点严格对齐' : '仍然没对上（看报告 / 日志）'}`
					+ '（本电脑多出来 / 改过的都进了回收目录，能恢复）',
				matched ? 8000 : 9000,
			);
			this.close();
			void this.afterApply();
		} catch (error) {
			this.plugin.reportProgress(null);
			const message = error instanceof Error ? error.message : String(error);
			this.reportEl.setText(`回退后应用仍未成功。原因：${message}。`);
			new Notice(`回退失败。原因：${message}。`, 9000);
			this.plugin.log.error('强制回退应用失败', error);
		}
	}

	private renderReport(plan: ApplyPlan): void {
		const { report } = plan;
		this.reportEl.empty();
		this.reportEl.createEl('h3', { text: '同步包内容' });

		const info = this.reportEl.createEl('ul', { cls: 'locally-save-facts' });
		const add = (text: string) => info.createEl('li', { text });
		add(`来源：${report.bundle.vault}，导出于 ${formatTime(report.bundle.created)}`);
		add(`类型：${report.bundle.mode === 'full' ? '完整备份' : '更新包'}`
			+ `，${report.bundle.entryCount} 个文件、${formatBytes(report.bundle.payloadBytes)}`);
		if (report.bundle.deletedCount > 0) add(`包里标记了 ${report.bundle.deletedCount} 个删除`);
		if (report.moves > 0) add(`包里带了 ${report.moves} 处移动/改名`);
		// 累积包里同一条移动会一直在：上次已经移动过、旧路径又被建出来时，目标那份要先进回收目录。
		// **必须当面说** —— 这是"会动到本地已有的东西"里最容易被忽略的一种。
		if (report.moveReplacements > 0) {
			add(`其中 ${report.moveReplacements} 处移动的目标位置已经有东西：`
				+ '动手时先把那份移到回收目录的「冲突」，再把包里的那份复制过去');
		}
		// 文件夹也要说清楚：只报文件的话，用户永远不知道目录这边差多少
		add(`文件夹：包里 ${report.bundleDirCount} 个 · 本地 ${report.localDirCount} 个`
			+ ` · 两台电脑都有 ${report.foldersInSync} 个`
			+ `${report.bundle.emptyDirCount > 0 ? `（其中 ${report.bundle.emptyDirCount} 个是空文件夹）` : ''}`
			+ `${report.bundleDirsUnknown ? '（旧版包没记空文件夹，只能数到有文件的那些）' : ''}`);

		// 旧版本导的包：它没记空文件夹，所以这次目录只建不删（否则会删错）
		if (report.bundleDirsUnknown) {
			this.reportEl.createEl('p', {
				text: '⚠ 旧版本导的包没记空文件夹：这次只建不删',
				cls: 'locally-save-warn',
			});
		}

		// 基准：两台机器互相发包时，"是不是从同一份完整备份算起"决定了这次应用确不确定。
		const baseGen = plan.info.header.baseGeneration;
		const baseGenText = baseGen === null ? '第 ? 代' : `第 ${baseGen} 版`;
		if (report.bundle.mode !== 'full') {
			if (plan.baselineAnchor) {
				/**
				 * **接上后续基准**（0.16.1）：包的起点比本机当前使用的基准靠后、那份完整备份又在本机。
				 * 用户拍板的原话："对面有 320 代的，112 代只是之前遗留，明显可以同步。"
				 */
				const anchor = plan.baselineAnchor;
				this.reportEl.createEl('p', {
					text: `接上后续完整备份：这份更新包从第 ${anchor.generation ?? '?'} 版那份完整备份出发，`
						+ '本电脑当前使用的是更早的一份。应用时按那份完整备份对齐 —— 中间那一段会补上，'
						+ `你自己相对本电脑当前使用的完整备份的 ${anchor.localChanges.length} 处改动会留着。`,
					cls: 'locally-save-hint',
				});
			} else if (report.viaMine) {
				// 合并过历史遗留的小包之后常见：我仍使用被并掉的那个状态，而这个包正好从那儿经过
				this.reportEl.createEl('p', {
					text: `这份更新包从第 ${baseGenText} 送到第 ${plan.info.header.targetGeneration} 版，`
						+ '本电脑当前使用的那份完整备份正好在它的路线上：应用后直接变成它送到的状态。',
					cls: 'locally-save-hint',
				});
			} else if (report.baselineMatch === 'match') {
				this.reportEl.createEl('p', {
					text: `完整备份：与这个包同一份完整备份（${baseGenText}），应用结果是确定的。`,
					cls: 'locally-save-hint',
				});
			} else if (report.targetIsMine) {
				// 这个包要送到的地方正好就是本机当前使用的那份完整备份：它点名要送的东西我全都有。
				this.reportEl.createEl('p', {
					text: `这份更新包要送到的完整备份（第 ${plan.info.header.targetGeneration} 版 · 完整备份 ${report.targetBaseline}）`
						+ '就是本电脑当前的那一份：包中没有本电脑缺少的内容，应用它不会改动文件。'
						+ `如需获取其他电脑后来的改动，请其他电脑按本电脑当前的完整备份编号 ${report.myBaseline ?? '未知'} 重新导出一份。`,
					cls: 'locally-save-hint',
				});
			} else if (report.baselineMatch === 'mismatch') {
				this.reportEl.createEl('p', {
					text: `⚠ 完整备份不一致：这个包从「${report.bundleBaseline}」算起，本电脑当前使用的是「${report.myBaseline}」。`
						+ '应用完会变成包送到的状态，不是从你这份往外延伸的结果。'
						+ `请其他电脑按本电脑的完整备份编号 ${report.myBaseline ?? '未知'} 重新导出一份。`,
					cls: 'locally-save-warn',
				});
				const actions = this.reportEl.createDiv({ cls: 'locally-save-bundle-actions' });
				const copy = actions.createEl('button', { text: '复制完整备份编号发给其他电脑', cls: 'locally-save-mini' });
				copy.addEventListener('click', () => {
					void copyLine(
						`本电脑的完整备份编号是 ${report.myBaseline ?? '未知'}（仓库「${this.plugin.vaultName()}」）。`
						+ '你导更新包时把「从哪个状态开始」选成这个内容编号那一项。',
					);
				});
				const align = actions.createEl('button', {
					text: '导出一份完整备份发过去…',
					cls: 'locally-save-mini',
				});
				align.addEventListener('click', () => {
					this.showExportTab({ wantChanges: false, wantFull: true });
				});
			} else {
				this.reportEl.createEl('p', {
					text: '这份更新包没有记录完整备份编号（旧版本导出），应用时按它送到的状态严格同步。',
					cls: 'locally-save-hint',
				});
			}
		} else {
			this.reportEl.createEl('p', {
				text: `应用之后，本电脑的完整备份会变成第 ${plan.info.header.targetGeneration} 版那份完整备份。`
					+ '完整备份是完全镜像：包里没有的本地文件、被覆盖的本地版本都会进回收目录。',
				cls: 'locally-save-hint',
			});
		}

		// 只拉不推：规则是"跟对面严格相等"。本机在包里没点名的文件上误改的，这次会被恢复，
		// 不能让用户以为是"合并"（双向那种方式才是保留本地改动、等回传）。
		if (plan.alignToPeer) {
			this.reportEl.createEl('p', {
				text: report.restored > 0
					? `仅拉：会把本电脑误改的 ${report.restored} 个文件恢复成完整备份那一版，你改的那份进回收目录。`
					: '仅拉：应用完与其他电脑严格相等。包外的本电脑改动会从完整备份恢复，不会当成“我这一半”留着。',
				cls: 'locally-save-hint',
			});
		}

		// 内容校验值：包里记着"导出方导完那一刻整个仓库长什么样"。应用完这边会算一个自己的跟它比，
		// **一样就是两边文件内容一致** —— 版本号（只说第几版）和基准校验值（只说明祖先是同一份）
		// 都回答不了这句话，用户专门要求提供这个编号。
		if (report.peerStateId) {
			this.reportEl.createEl('p', {
				text: `包里的内容编号：${describeStateId(report.peerStateId)}。应用完会再算一个跟它比，一样就说明两台电脑内容一致。`,
				cls: 'locally-save-hint',
			});
		} else {
			this.reportEl.createEl('p', {
				text: '旧版包没记内容内容编号，应用完没法对账。',
				cls: 'locally-save-hint',
			});
		}

		// 没有可做的事就**大声说出来**：用户看到"写入 0、跳过 1"很容易以为应用失败了
		// （报过：拿到对方发来的包、打开一看"没应用"，本地早就是那一版了）
		if (plan.actions.length === 0 && plan.foldersToRemove.length === 0) {
			this.reportEl.createEl('p', {
				text: `包里的东西本电脑都已经有了（${report.synchronized}/${report.bundle.entryCount} 个文件一致），`
					+ '应用不会改动文件。',
				cls: 'locally-save-hint',
			});
		}

		// 包里**点名了哪些文件**：折叠着列出来。
		// 值得占这块地方的原因：用户报过"更新里明明写了 X，却没应用" ——
		// 一看这个列表就知道"包里压根没有那个文件"，不用去猜是应用失败还是对方没打包。
		const entries = plan.info.header.entries;
		const deletedNames = plan.info.header.deleted.map(item => item.path);
		if (entries.length > 0 || deletedNames.length > 0) {
			const details = this.reportEl.createEl('details', { cls: 'locally-save-details' });
			const listed = Math.min(entries.length, MAX_LISTED);
			details.createEl('summary', {
				text: `包里点名了 ${entries.length} 个文件`
					+ `${deletedNames.length > 0 ? `，另有 ${deletedNames.length} 个删除` : ''}`
					+ '（展开查看；清单里没有的，包里也没有）',
			});
			const list = details.createEl('ul', { cls: 'locally-save-facts' });
			for (const entry of entries.slice(0, listed)) {
				list.createEl('li', { text: `${entry.path}（${formatBytes(entry.size)}）` });
			}
			if (entries.length > listed) {
				list.createEl('li', { text: `… 其余 ${entries.length - listed} 个已省略`, cls: 'locally-save-more' });
			}
			for (const path of deletedNames.slice(0, MAX_LISTED)) {
				list.createEl('li', { text: `删除：${path}`, cls: 'locally-save-warn' });
			}
			if (deletedNames.length > MAX_LISTED) {
				list.createEl('li', { text: `… 其余 ${deletedNames.length - MAX_LISTED} 个删除已省略`, cls: 'locally-save-more' });
			}
		}

		// 同步程度：接收方最关心的一个数（文件与文件夹分开说，别只报文件）
		this.reportEl.createEl('h3', { text: `与该包一致的文件占比 ${report.syncPercent}%` });
		this.reportEl.createEl('p', {
			text: `${report.synchronized} / ${report.bundle.entryCount} 个文件已一致`
				+ `；文件夹 ${report.foldersInSync} / ${report.bundleDirCount} 个两台电脑都有`,
			cls: 'locally-save-hint',
		});

		const detail = this.reportEl.createEl('ul', { cls: 'locally-save-facts' });
		const line = (text: string) => detail.createEl('li', { text });
		line(`新增 ${report.adds} 个`);
		line(`覆盖 ${report.overwrites} 个`);
		if (report.forcedOverwrites > 0) {
			line(`其中 ${report.forcedOverwrites} 个本地也改过：用包里的版本覆盖，旧版进回收目录`);
		}
		if (report.historyMatches > 0) {
			line(`其中 ${report.historyMatches} 个：本地仍使用其他电脑发过的中间版本，直接覆盖`);
		}
		if (report.conflicts > 0) line(`本地也改过、会留冲突副本的：${report.conflicts} 个`);
		if (report.deletes > 0) line(`删除 ${report.deletes} 个（本地未改动过的）`);
		if (report.keptDeletes > 0) line(`包里要求删、但本地改过所以保留的：${report.keptDeletes} 个`);
		if (report.extraDeletes > 0) line(`本地有、包里没有、且其他电脑删过的：${report.extraDeletes} 个`);
		if (report.moves > 0) line(`改名 / 移动 ${report.moves} 个`);
		if (report.foldersToCreate > 0) line(`补建 ${report.foldersToCreate} 个文件夹`);
		if (report.foldersToRemove > 0) line(`删掉 ${report.foldersToRemove} 个本地空文件夹`);
		if (report.foldersKept > 0) {
			// **把路径写出来**：这几个文件夹就是"应用完编号还不一致"的全部线索，
			// 只说"留着 N 个"用户没法处理（里面被排除规则挡住的东西删不掉，得他自己清）
			const shown = plan.foldersKept.slice(0, 5);
			const more = plan.foldersKept.length > shown.length ? ` … 等 ${plan.foldersKept.length} 个` : '';
			line(`留着 ${report.foldersKept} 个本地文件夹：${shown.join('、')}${more}`
				+ '（里面有被排除规则挡住的文件，清掉后再应用一次）');
		}

		// 两台机器互相发包时，每台只握着改动的一半 —— 应用前就把"我这半还剩多少"摊开
		if (report.pendingChanges !== null && (report.pendingChanges > 0 || (report.pendingDeletes ?? 0) > 0)) {
			line(`本电脑还有 ${report.pendingChanges} 个改动`
				+ `${(report.pendingDeletes ?? 0) > 0 ? `、${report.pendingDeletes} 个删除` : ''}`
				+ '是其他电脑没有的，下次导出更新包会带上');
		}
		// 这个包的起点不是本机当前使用的这一份包（但内容上我正好在它的路线上）：应用完我就接在它那份起点上
		if (report.baselineAdopted) {
			line(`应用完你会完整备份是第 ${report.baselineAdopted.generation} 版那份完整备份上`
				+ `（${report.baselineAdopted.hash}）；这个包就是从它算起`);
		}

		if (!report.sameLineage) {
			this.reportEl.createEl('p', {
				text: '这份更新包不是从本电脑当前使用的完整备份导出的，应用后以它送到的状态为准。',
				cls: 'locally-save-warn',
			});
		}
		/**
		 * **不再拿 `parentBundleId` 判"漏了中间那份包"**：它是导出方"上一次导出的是哪一份"，
		 * 不是"我上一次应用的是哪一份"。基准模型里两边都以同一份完整备份为基准往外长，
		 * 这两个 ID 不一致是常态 —— 提示只会在正常现场误报（用户报告的：回退到第 112 版
		 * 完整备份、内容严格等于 112，再应用「112 → 最新」却被说"中间可能还有一份没到"）。
		 * 真该拦的（基准不是同一份）由 `checkAncestor` 在前面拦截并指路。
		 */
		if (report.generationGap !== null && report.generationGap > 0) {
			this.reportEl.createEl('p', {
				text: `⚠ 你还没从这个包所基于的完整备份出发（差 ${report.generationGap} 代）。`
					+ '请其他电脑从本电脑当前使用的那份完整备份重新导出一份更新包，或者把那份完整备份发过来（应用它会镜像覆盖本电脑内容）。',
				cls: 'locally-save-warn',
			});
		}
	}

	private async apply(): Promise<void> {
		const plan = this.plan;
		const file = this.current;
		if (!plan || !file) return;

		// 防呆第三层：真要删文件 / 覆盖本地改动之前，把账摊开让人再点一次
		if (isDestructivePlan(plan)) {
			new ConfirmApplyModal(this.app, plan, () => { void this.runApply(); }).open();
			return;
		}
		await this.runApply();
	}

	/**
	 * **动手前先把"我这边的东西"存成一个包**（用户要的："本地最新更新保存为一个更新包"）。
	 *
	 * 引擎那边负责起点与内容（`export.ts` 的 `parkLocalChangesFor`）：
	 * 起点＝**这份包送到的状态**，内容＝我现在的仓库，并且不推进我这边 ——
	 * 于是这一份就是「**包送到的状态 → 这个状态加上我的改动**」：本地改过/删过/新建而在包里
	 * 没提到的那些，全在里面。我自己应用它＝把东西加回来，发给对方（他仍使用同一状态）＝同理。
	 *
	 * **返回 null ＝ 我这边跟那份状态没有任何差别，没什么可存的**（不是失败）。
	 */
	private async parkLocalChanges(plan: ApplyPlan): Promise<string | null> {
		const outcome = await parkLocalChangesFor({
			settings: this.plugin.settings,
			log: this.plugin.log,
			vaultRoot: this.plugin.vaultRoot(),
			vaultName: this.plugin.vaultName(),
			stateFile: this.plugin.stateFile(),
			mode: 'changes',
			outDir: this.effectiveDir(),
			configDir: this.plugin.configDir(),
			onProgress: (done, total, path) => this.plugin.reportProgress({ done, total, path, label: '导出中' }),
		}, { header: plan.info.header, contentBefore: plan.contentBefore });
		return outcome.file;
	}

	private async runApply(): Promise<void> {
		let plan = this.plan;
		const file = this.current;
		if (!plan || !file) return;
		this.reportEl.setText('正在应用…');
		try {
			/**
			 * 严格档会覆盖 / 移走我这边的东西 → 先把"我这一半"存成一个包。
			 *
			 * **每次都试着存**（不再看 `pendingChanges` 那个数）：那个数是"相对我自己使用的完整备份"算的，
			 * 完整备份那一趟会漏（见 `parkLocalChanges`）；真没什么可存时本次只是白扫一遍，
			 * 会直接告诉我们"没有差别"（返回 null），不写空包。
			 *
			 * **只拉不推不存"我这一半"**：目标是跟对面严格相等，本机误改会被 `restore`
			 * 从基准完整备份恢复进回收目录；再存一份回传包等于把误改当成要发出去的东西。
			 * 完整备份也采用这种方式（`alignToPeer` 对它是 false），所以判据在 `shouldParkLocalChanges` 里
			 * 一并带上方向 —— 用户报告的现场：仅拉的机器回退到第 112 版完整备份，
			 * 只同步了一下，却冒出一个包被 git 推了上去。
			 */
			const wantedPark = shouldParkLocalChanges(plan, this.receiveOnly());
			let parked: string | null = null;
			if (wantedPark) {
				this.reportEl.setText('正在先存下本电脑的东西…');
				parked = await this.parkLocalChanges(plan);
				this.reportEl.setText('正在应用…');
			}
			let result = await executeBundlePlan(plan, {
				...this.optionsFor(file),
				keepBackup: plan.options.keepBackup,
				onProgress: (done, total, path) => this.plugin.reportProgress({ done, total, path, label: '应用中' }),
			});
			this.plugin.reportProgress(null);
			/**
			 * **保底：应用完没对上，就强制回退到基准再应用一遍。**
			 *
			 * 用户的原话："有完整备份和对应更新包的情况下，是包括了所有信息，一定能更新成功的。"
			 * 所以不再把"编号还差一点"当成终态：
			 * - 计划里说会到位的路径没到位（`effects`）/ 有动作失败 → 回退；
			 * - 「仅拉」时严格相等是承诺，编号不一致 → 也回退。
			 *
			 * 回退 = 把本机当前使用的那份完整备份按完全镜像应用一遍，再把这份更新包重新应用 ——
			 * 本机多出来 / 改过的进回收目录（`parked` 那一份里也有一整套）。
			 * 基准完整备份不在本机时报错并指路，绝不悄悄换一份。
			 */
			let recoveryError: string | null = null;
			let recovered = false;
			const broken = result.failed.length > 0
				|| result.effects?.ok === false
				|| (plan.alignToPeer && result.stateIdCompare !== 'match');
			if (broken && plan.info.header.mode === 'changes') {
				this.reportEl.setText('内容不一致，正在回退到完整备份后重新应用…');
				try {
					const again = await recoverToBaselineAndApply({
						...this.optionsFor(file),
						keepBackup: plan.options.keepBackup,
					});
					plan = again.plan;
					result = again.result;
					recovered = true;
				} catch (error) {
					recoveryError = error instanceof Error ? error.message : String(error);
					this.plugin.log.error('强制回退应用失败', error);
				}
			}
			/**
			 * 状态栏重新按"统一的那一套"算：git 推送和拉取结果 + 每台电脑的内容状态。
			 * 以前这里手写一句"同步包已应用（写入 N）"，把"对方：…"整段盖掉了 ——
			 * 用户应用完只看到自己写入了几个文件，看不到对面到底同没同步。
			 */
			await refreshStatusBar(this.plugin);

			const parts = recovered
				? [`强制回退到第 ${result.recovered?.baselineGeneration ?? '?'} 版完整备份再应用`]
				: [`写入 ${result.written}`, `跳过 ${result.skipped}`];
			if (recovered) {
				parts.push(result.recovered?.matched ? '现在与包里那一点严格对齐' : '回退后仍然没对上（看报告）');
			}
			if (result.conflicts > 0) parts.push(`冲突 ${result.conflicts}`);
			if (result.deleted > 0) {
				parts.push(`删除 ${result.deleted}`
					+ (plan.report.localExtras > 0 ? `（其中 ${plan.report.localExtras} 个是你本地多出来的）` : ''));
			}
			const overwritten = plan.report.forcedOverwrites;
			if (overwritten > 0) parts.push(`覆盖你改过的 ${overwritten} 个（你那一版移到了回收目录）`);
			if (result.restored > 0) {
				parts.push(`恢复你误改的 ${result.restored} 个（旧版本移到了回收目录）`);
			}
			if (result.moved > 0) parts.push(`改名 ${result.moved}`);
			if (result.foldersCreated > 0) parts.push(`新建文件夹 ${result.foldersCreated}`);
			if (result.foldersRemoved > 0) parts.push(`清理空文件夹 ${result.foldersRemoved}`);
			if (result.failed.length > 0) {
				// 失败的要**列出来**，只说"失败 N 个"等于没说
				const shown = result.failed.slice(0, 5).map(item => `${item.path}（${item.error}）`);
				const more = result.failed.length > shown.length ? ` … 等 ${result.failed.length} 个` : '';
				parts.push(`失败 ${result.failed.length}：${shown.join('；')}${more}`);
			}

			// 欠账式回传：**不立刻生成回传包**（对方收到又生成一个，两边互相套娃 —— 用户报过）。
			// 只在通知里提一句"你这边还有 N 个改动没发出去"，它们会随下次导出更新包一起带过去。
			// （`parked` 那种方式例外：改动已经进包了，说"没发出去"没意义）
			/**
			 * **完整备份 / 差分更新包没落准**：有文件没写成、或者有文件夹删不掉。
			 * 这时**基准不会换过去**（见 `apply.ts` 里 `landedOnBaseline` 那段）——
			 * 必须当面说，否则用户会以为"已经回到 100 代了"（用户报告的现场）。
			 * 删不掉的文件夹就是下一趟要处理的全部线索，直接列出来。
			 *
			 * 注意判据**不是**"内容校验值不一致"：仍使用一个点的机器允许有本地改动
			 * （检查点走合并档时会留着），那不算没写成。
			 */
			const wantsBaseline = plan.info.header.mode === 'full' || plan.info.header.targetFullBundle === true;
			const landedCleanly = result.failed.length === 0 && plan.foldersKept.length === 0;
			if (wantsBaseline && !landedCleanly) {
				parts.push('⚠ 没写成这份完整备份：有文件没写成或有文件夹删不掉，完整备份没有换过去');
				if (plan.foldersKept.length > 0) {
					const shown = plan.foldersKept.slice(0, 5);
					const more = plan.foldersKept.length > shown.length ? ` … 等 ${plan.foldersKept.length} 个` : '';
					parts.push(`删不掉的文件夹：${shown.join('、')}${more}`
						+ '（里面有被排除规则挡住的文件，例如 desktop.ini、*.lsave；清掉后再应用一次）');
				}
			}
			const owed = (plan.report.pendingChanges ?? 0) + (plan.report.pendingDeletes ?? 0);
			if (owed > 0 && !parked && !this.receiveOnly()) {
				parts.push(`本电脑还有 ${owed} 个改动没发出去，下次导出更新包会带上`);
			}

			// 我这一半的去处：存下来的那一份包**起点就是这份包送到的状态**，
			// 所以我自己应用它＝把东西加回来，发给对方（他用同一个状态上）应用＝同理。
			// 注意别说成"接在刚应用到的基准上"：**应用更新包不改变基准**（0.14 起只有完整备份会动它）
			if (parked) {
				parts.push(`本电脑的改动已存成 ${parked}（从这份包送到的状态算起；自己应用或发给其他电脑都能把改动加回来）`);
			} else if (wantedPark) {
				parts.push('本电脑跟那份状态没有差别，没有另存包');
			}
			if (recoveryError !== null) {
				parts.push(`⚠ 不一致，强制回退也没成功：${recoveryError}`);
			}

			// 内容校验值那句话必须进通知：应用完这个窗口就关了，报告里的字用户看不到 ——
			// "两边到底一不一样"就是他最想知道的那句。
			// 什么都没写 / 没删 / 没建：说明本来就已经是包里那一版了，
			// 别报成"写入 0、跳过 N"那样让人以为应用失败了
			const didNothing = result.written === 0 && result.deleted === 0 && result.moved === 0
				&& result.restored === 0 && result.foldersCreated === 0 && result.foldersRemoved === 0;
			const matched = result.stateIdCompare === 'match' || !plan.info.header.stateId;
			/**
			 * **"编号还差一点"要说清差在哪**：只说结论的话，用户与对面 agent 都只能猜
			 * （0.16.1 之前就是这样，真机排查全靠肉眼 diff 整个库）。`stateIdGap` 是应用时
			 * 按包的清单逐条对出来的：多出来 / 缺 / 内容不同，以及其中多少被本机排除规则挡住。
			 */
			const gapParts: string[] = [];
			const gap = result.stateIdGap ?? null;
			if (gap && !matched) {
				if (gap.files.extra > 0) gapParts.push(`本电脑多 ${gap.files.extra} 个文件`);
				if (gap.files.missing > 0) gapParts.push(`缺 ${gap.files.missing} 个文件`);
				if (gap.files.changed > 0) gapParts.push(`${gap.files.changed} 个内容不同`);
				if (gap.dirs.extra > 0) gapParts.push(`多 ${gap.dirs.extra} 个文件夹`);
				if (gap.dirs.missing > 0) gapParts.push(`缺 ${gap.dirs.missing} 个文件夹`);
				if (gap.excludedMissing > 0) {
					gapParts.push(`其中 ${gap.excludedMissing} 个被本电脑排除规则挡住（两台机器的排除规则要一样）`);
				}
				const sample = [...gap.extraSample, ...gap.missingSample, ...gap.changedSample].slice(0, 3);
				if (sample.length > 0) gapParts.push(`例：${sample.join('、')}`);
				if (gapParts.length > 0) parts.push(`编号差在：${gapParts.join('；')}`);
			}
			// **没写任何东西 ≠ 两边一样**：可能正是"删不掉的文件夹 / 写不进去的文件"让编号不一致
			if (didNothing && result.failed.length === 0 && matched && landedCleanly && recoveryError === null) {
				new Notice('没有改动 · 本地已经是最新', 5000);
			} else {
				const same = recoveryError !== null
					? '不一致，强制回退失败（看报告）'
					: result.stateIdCompare === 'match'
						? (recovered ? '两台电脑内容一致（强制回退到完整备份后）' : '两台电脑内容一致')
						: (wantsBaseline && !landedCleanly
							? '没换到完整备份（看报告）'
							: `编号还差一点${gapParts.length > 0 ? `（${gapParts.join('；')}）` : ''}`);
				new Notice(`已应用同步包 · ${same}`, recoveryError !== null ? 9000 : 6000);
			}
			if (parts.length > 0) this.plugin.log.debug(`应用报告：${parts.join(' · ')}`);
			this.close();
			/**
			 * **应用完马上把新状态写回远程仓库并推上去**（只拉那台尤其要紧）：
			 * 对面一直看不到"我应用完了 / 我回到哪一个状态"，只能靠它下次自己同步 ——
			 * 用户报告的"应用完了两边还是各说各话"有一半是这一步没做。
			 * 失败不挡应用本身：状态文件已经写入磁盘了，下一轮 30 秒节拍还会再试。
			 */
			void this.afterApply();
		} catch (error) {
			this.plugin.reportProgress(null);
			const message = error instanceof Error ? error.message : String(error);
			this.reportEl.setText(`应用失败：${message}`);
			new Notice(`应用同步包失败：${message}`, 8000);
			this.plugin.log.error('应用同步包失败', error);
		}
	}

	/**
	 * 应用完了收尾：先把新状态报到远程仓库，再**看看本机缺不缺这个基准的完整备份**。
	 *
	 * 第二条是 0.18.1 加的（用户拍板："接受后也要导出一个完整备份，保证两边完整备份相同，
	 * 然后才继续更新"）：应用**差分更新包**之后本机手里只有那份更新包，`fullFile` 是空的 ——
	 * 补一份之后两台机器各持一份同一份基准，「恢复本机误改」「强制回退」才有东西可读，
	 * 也才能给第三台机器导差分更新包。应用的是**完整备份**时它自己就有包文件，这一步立刻返回。
	 *
	 * 顺序固定：先报状态（快、且对面等着看），再写几百 MB。两件事都失败不影响应用本身。
	 */
	private async afterApply(): Promise<void> {
		await this.reportToShelf();
		try {
			const sentence = await ensureLocalBaselineBundle(this.plugin, this.effectiveDir());
			if (sentence) new Notice(sentence, 15000);
		} catch (error) {
			this.plugin.log.error('导出新的完整备份失败', error);
			new Notice(`没能导出新的完整备份（看日志）：${describe(error)}`, 10000);
		}
	}

	/**
	 * 应用完把"我现在在哪一步"写进远程仓库并推上去（`syncGitNow` 里会写 `.lsave-peers`）。
	 *
	 * 只在那台机器**开了 git、而且远程仓库已经接上**时才有意义；失败只记日志 ——
	 * 应用本身已经成功，不该让一次网络失败看起来像应用失败。
	 */
	private async reportToShelf(): Promise<void> {
		if (!this.plugin.settings.gitEnabled) return;
		try {
			await syncGitNow(this.plugin, { quiet: true });
		} catch (error) {
			this.plugin.log.debug('应用后上报状态失败（下一轮同步还会再试）', error);
		}
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 复制一句话到剪贴板（**只写不读**，跟列表里那个「复制路径」同一条路子）。
 * 用途：基准不一致时，把这边的校验值原样发给对方 —— 让他照着选起点，比来回描述省事。
 */
async function copyLine(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		new Notice(`已复制：${text}`, 12000);
	} catch {
		new Notice(`没能写进剪贴板，内容如下：${text}`, 15000);
	}
}

/**
 * 应用前的确认框。
 *
 * 只在"真会动到本地已有的东西"时才弹（删文件 / 覆盖本地改动）——
 * 平时应用一个纯新增的包不该被打断。弹的时候把账摊开：删几个、覆盖几个、去哪了。
 */
class ConfirmApplyModal extends Modal {
	private plan: ApplyPlan;
	private onConfirm: () => void;

	constructor(app: App, plan: ApplyPlan, onConfirm: () => void) {
		super(app);
		this.plan = plan;
		this.onConfirm = onConfirm;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { report } = this.plan;
		contentEl.empty();
		setupModal(this);
		contentEl.createEl('h2', { text: '确认应用' });

		const deleting = this.plan.actions.filter(action => action.kind === 'delete').map(action => action.path);
		const paths = deleting;

		const facts = contentEl.createEl('ul', { cls: 'locally-save-facts' });
		if (report.conflicts > 0) {
			facts.createEl('li', {
				text: `两台电脑都改动过：${report.conflicts} 个。用包里的版本覆盖，你改过的那份进回收目录。`,
			});
		}
		if (report.forcedOverwrites > 0) {
			facts.createEl('li', { text: `会覆盖 ${report.forcedOverwrites} 个本地改动过的文件` });
		}
		if (report.restored > 0) {
			facts.createEl('li', {
				text: `会恢复 ${report.restored} 个你误改的文件（仅拉：与其他电脑严格相等；旧版本进回收目录）`,
			});
		}
		if (paths.length > 0) {
			facts.createEl('li', {
				text: `会删除 ${paths.length} 个本地文件`
					+ (report.localExtras > 0
						? `（其中 ${report.localExtras} 个是你本地多出来的）`
						: ''),
			});
		}
		if (this.plan.foldersToRemove.length > 0) {
			facts.createEl('li', {
				text: `会删掉 ${this.plan.foldersToRemove.length} 个本地空文件夹`,
			});
		}
		facts.createEl('li', {
			text: report.keepBackup
				? '被覆盖、删掉或冲突的本地版本都会进回收目录（仓库/.trash/locally-save），能恢复。'
				: '⚠ 回收目录已关：被覆盖或删掉的本地版本会直接消失。',
		});

		if (paths.length > 0) {
			contentEl.createEl('h3', { text: '会被删掉的文件' });
			const list = contentEl.createDiv({ cls: 'locally-save-list' });
			for (const item of paths.slice(0, MAX_ROWS)) {
				list.createDiv({ text: item, cls: 'locally-save-row is-delete' });
			}
			if (paths.length > MAX_ROWS) {
				list.createDiv({ text: `… 其余 ${paths.length - MAX_ROWS} 个已省略`, cls: 'locally-save-more' });
			}
		}

		if (this.plan.foldersToRemove.length > 0) {
			contentEl.createEl('h3', { text: '会被删掉的空文件夹' });
			const list = contentEl.createDiv({ cls: 'locally-save-list' });
			for (const item of this.plan.foldersToRemove.slice(0, MAX_ROWS)) {
				list.createDiv({ text: `${item}/`, cls: 'locally-save-row is-delete' });
			}
			contentEl.createEl('p', {
				text: '只删空文件夹；里面还有东西就跳过。',
				cls: 'locally-save-hint',
			});
		}

		new Setting(contentEl)
			.addButton(button => button
				.setButtonText('取消')
				.onClick(() => this.close()))
			.addButton(button => {
				button.setButtonText('确认应用');
				markDestructive(button);
				button.onClick(() => {
					this.close();
					this.onConfirm();
				});
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 命令 / 按钮入口：打开合并后的窗口并停在「导出同步包」标签 */
export class ExportBundleModal extends BundleModal {
	constructor(app: App, plugin: LocallySavePlugin, options: ExportPreset = {}) {
		super(app, plugin, { ...options, initialMode: 'export' });
	}
}

/** 命令 / 拖放 / 协议入口：打开合并后的窗口并停在「应用同步包」标签 */
export class ApplyBundleModal extends BundleModal {
	constructor(app: App, plugin: LocallySavePlugin, initialPath?: string) {
		super(app, plugin, { initialMode: 'apply', initialPath });
	}
}
