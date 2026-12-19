import { Plus, Sliders, Trash2, Type } from "lucide-react";
import { useState } from "react";
import LicenseNotice from "../../../components/LicenseNotice";
import {
	addNGCommand,
	addNGId,
	addNGWord,
	getSettings,
	type NicoJKSettings,
	normalizeLiveCommentSource,
	removeNGCommand,
	removeNGId,
	removeNGWord,
	saveSettings,
} from "../ng-settings";

type NumericSettingKey =
	| "replaySessionLimit"
	| "chapterWindowSeconds"
	| "chapterCooldownSeconds"
	| "chapterMinimumCount"
	| "chapterSeekLeadSeconds";

type NumericSettingDrafts = Record<NumericSettingKey, string>;

const NUMERIC_SETTING_FIELDS: Array<{
	key: NumericSettingKey;
	label: string;
	description: string;
	min: number;
	max: number;
	step: number;
}> = [
	{
		key: "chapterWindowSeconds",
		label: "チャプター判定幅",
		description: "コメントを同じチャプター候補として束ねる秒数",
		min: 1,
		max: 120,
		step: 1,
	},
	{
		key: "chapterCooldownSeconds",
		label: "チャプター間隔",
		description: "連続したチャプター候補を抑制する最小秒数",
		min: 0,
		max: 1800,
		step: 1,
	},
	{
		key: "chapterMinimumCount",
		label: "チャプター最小件数",
		description: "1 つの候補として採用するための最小コメント数",
		min: 1,
		max: 50,
		step: 1,
	},
	{
		key: "chapterSeekLeadSeconds",
		label: "チャプター余白秒数",
		description: "チャプター移動時に余白として持たせる秒数",
		min: 0,
		max: 300,
		step: 1,
	},
];

function buildRevealKey(value: string) {
	return `word:${value}`;
}

function maskSettingValue(value: string) {
	const chars = Array.from(value);
	if (chars.length <= 1) {
		return value;
	}
	if (chars.length === 2) {
		return `${chars[0]}*`;
	}
	return `${chars[0]}${"*".repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

function buildNumericDrafts(settings: NicoJKSettings): NumericSettingDrafts {
	return {
		replaySessionLimit: String(settings.replaySessionLimit),
		chapterWindowSeconds: String(settings.chapterWindowSeconds),
		chapterCooldownSeconds: String(settings.chapterCooldownSeconds),
		chapterMinimumCount: String(settings.chapterMinimumCount),
		chapterSeekLeadSeconds: String(settings.chapterSeekLeadSeconds),
	};
}

export default function OptionsPage() {
	const initialSettings = getSettings();
	const [settings, setSettings] = useState<NicoJKSettings>(initialSettings);
	const [newWord, setNewWord] = useState("");
	const [wordError, setWordError] = useState<string | null>(null);
	const [newId, setNewId] = useState("");
	const [newCommand, setNewCommand] = useState("");
	const [miyouEmail, setMiyouEmail] = useState(initialSettings.miyouEmail);
	const [miyouPassword, setMiyouPassword] = useState(
		initialSettings.miyouPassword,
	);
	const [numericDrafts, setNumericDrafts] = useState<NumericSettingDrafts>(() =>
		buildNumericDrafts(initialSettings),
	);
	const [revealedValues, setRevealedValues] = useState<Set<string>>(
		() => new Set(),
	);

	const syncSettings = (nextSettings: NicoJKSettings) => {
		setSettings(nextSettings);
		setNumericDrafts(buildNumericDrafts(nextSettings));
	};

	const refresh = () => syncSettings(getSettings());

	const toggleReveal = (value: string) => {
		const revealKey = buildRevealKey(value);
		setRevealedValues((prev) => {
			const next = new Set(prev);
			if (next.has(revealKey)) {
				next.delete(revealKey);
			} else {
				next.add(revealKey);
			}
			return next;
		});
	};

	const hideReveal = (value: string) => {
		const revealKey = buildRevealKey(value);
		setRevealedValues((prev) => {
			if (!prev.has(revealKey)) {
				return prev;
			}
			const next = new Set(prev);
			next.delete(revealKey);
			return next;
		});
	};

	const commitNumericSetting = (key: NumericSettingKey) => {
		const draft = numericDrafts[key].trim();
		if (draft === "") {
			setNumericDrafts((prev) => ({
				...prev,
				[key]: String(settings[key]),
			}));
			return;
		}

		syncSettings(
			saveSettings({
				...settings,
				[key]: Number(draft),
			}),
		);
	};

	const handleNumericDraftChange = (key: NumericSettingKey, value: string) => {
		setNumericDrafts((prev) => ({
			...prev,
			[key]: value,
		}));
	};

	const handleSecondarySourceOpacityChange = (
		e: React.ChangeEvent<HTMLInputElement>,
	) => {
		const val = parseFloat(e.target.value);
		syncSettings(
			saveSettings({
				...settings,
				secondarySourceOpacity: val,
			}),
		);
	};

	const handleAddWord = (e: React.FormEvent) => {
		e.preventDefault();
		const error = addNGWord(newWord);
		setWordError(error);
		if (error) return;
		setNewWord("");
		refresh();
	};

	const handleAddId = (e: React.FormEvent) => {
		e.preventDefault();
		if (newId.trim()) {
			addNGId(newId.trim());
			setNewId("");
			refresh();
		}
	};

	const handleDeleteWord = (word: string) => {
		hideReveal(word);
		removeNGWord(word);
		refresh();
	};

	const handleDeleteId = (id: string) => {
		removeNGId(id);
		refresh();
	};

	const handleAddCommand = (e: React.FormEvent) => {
		e.preventDefault();
		if (newCommand.trim()) {
			addNGCommand(newCommand.trim());
			setNewCommand("");
			refresh();
		}
	};

	const handleDeleteCommand = (command: string) => {
		removeNGCommand(command);
		refresh();
	};

	return (
		<div className="p-6 bg-[#1a1a1a] text-white min-h-full max-w-2xl mx-auto">
			<h2 className="text-xl font-bold mb-6 border-b border-gray-700 pb-2">
				NicoJK 設定
			</h2>

			<div className="flex flex-col gap-6">
				{/* Display Settings */}
				<div className="bg-[#252525] p-4 rounded-lg shadow-lg">
					<div className="flex items-center gap-2 mb-4 text-indigo-400">
						<Sliders size={20} />
						<h3 className="font-bold">表示設定</h3>
					</div>
					<div className="rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<div className="mb-2 flex justify-between text-sm">
							<span className="font-medium text-gray-100">
								セカンダリコメントの濃度倍率
							</span>
							<span className="font-mono text-indigo-300">
								{Math.round(settings.secondarySourceOpacity * 100)}%
							</span>
						</div>
						<p className="mb-3 text-xs leading-relaxed text-gray-400">
							別/サイマルコメントに追加で適用されます。
						</p>
						<input
							type="range"
							min="0.0"
							max="1.0"
							step="0.05"
							value={settings.secondarySourceOpacity}
							onChange={handleSecondarySourceOpacityChange}
							className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-gray-700 accent-indigo-500"
						/>
					</div>
				</div>

				{/* Comment Processing Settings */}
				<div className="rounded-lg bg-[#252525] p-4 shadow-lg">
					<div className="mb-4 flex items-center gap-2 text-indigo-400">
						<Sliders size={20} />
						<h3 className="font-bold">コメント処理設定</h3>
					</div>
					<label className="flex items-start gap-2 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<input
							type="checkbox"
							checked={settings.showResponseAnchorComments}
							onChange={() =>
								syncSettings(
									saveSettings({
										...settings,
										showResponseAnchorComments:
											!settings.showResponseAnchorComments,
									}),
								)
							}
							className="form-checkbox mt-0.5 h-5 w-5 shrink-0"
						/>
						<span>
							<span className="block text-sm font-medium text-gray-100">
								処理後アンカーコメントを表示する
							</span>
							<span className="mt-1 block text-xs leading-relaxed text-gray-400">
								レスアンカー（&gt;&gt;123など）を含むコメントをレンダラーに表示します。初期状態では非表示です。
							</span>
						</span>
					</label>
					<label className="mt-3 flex items-start gap-2 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<input
							type="checkbox"
							checked={settings.deduplicateComments}
							onChange={() =>
								syncSettings(
									saveSettings({
										...settings,
										deduplicateComments: !settings.deduplicateComments,
									}),
								)
							}
							className="form-checkbox mt-0.5 h-5 w-5 shrink-0"
						/>
						<span>
							<span className="block text-sm font-medium text-gray-100">
								重複コメントを自動で排他する
							</span>
							<span className="mt-1 block text-xs leading-relaxed text-gray-400">
								同じID・本文の重複コメントを自動NGとして扱います。NGフィルターを外すと表示できます。
							</span>
						</span>
					</label>
				</div>

				{/* NG Settings */}
				<div className="bg-[#252525] p-4 rounded-lg shadow-lg">
					<div className="flex items-center gap-2 mb-6 text-red-400">
						<Type size={20} />
						<h3 className="font-bold">NG設定</h3>
					</div>
					<div className="space-y-4">
						{/* NG Words */}
						<div>
							<label
								htmlFor="ng-word"
								className="block mb-2 text-sm font-medium text-gray-200"
							>
								NGワード
							</label>
							<p id="ng-word-help" className="mb-3 text-xs text-gray-400">
								通常の文字列は部分一致、/.../ は正規表現として扱います。 例:
								/^広告/、/spam/i（i 付きは大文字・小文字を区別しません）。
							</p>
							<form onSubmit={handleAddWord} className="flex gap-2 mb-3">
								<input
									id="ng-word"
									type="text"
									value={newWord}
									onChange={(e) => {
										setNewWord(e.target.value);
										setWordError(null);
									}}
									placeholder="単語や /正規表現/ を追加..."
									aria-invalid={wordError != null}
									aria-describedby={
										wordError ? "ng-word-help ng-word-error" : "ng-word-help"
									}
									className="min-w-0 flex-1 bg-[#333] border border-gray-600 rounded px-3 py-1 text-base focus:outline-none focus:border-red-500"
								/>
								<button
									type="submit"
									aria-label="NGワードを追加"
									className="bg-red-600 hover:bg-red-700 p-2 rounded text-white"
								>
									<Plus size={16} />
								</button>
							</form>
							{wordError && (
								<p
									id="ng-word-error"
									role="alert"
									className="mb-3 text-sm text-red-400"
								>
									{wordError}
								</p>
							)}
							<div className="space-y-2 max-h-32 overflow-y-auto pr-1">
								{settings.ngWords.length === 0 && (
									<p className="text-gray-500 text-sm italic">登録なし</p>
								)}
								{settings.ngWords.map((word) => (
									<div
										key={word}
										className="flex justify-between items-center bg-[#333] px-3 py-2 rounded text-sm"
									>
										<button
											type="button"
											onClick={() => toggleReveal(word)}
											className="flex-1 text-left truncate pr-3 text-white/90 active:text-white"
											aria-label={`NGワードを${revealedValues.has(buildRevealKey(word)) ? "非表示" : "表示"}に切り替え`}
										>
											{revealedValues.has(buildRevealKey(word))
												? word
												: maskSettingValue(word)}
										</button>
										<button
											type="button"
											onClick={() => handleDeleteWord(word)}
											aria-label="NGワードを削除"
											className="text-gray-400 hover:text-red-400"
										>
											<Trash2 size={14} />
										</button>
									</div>
								))}
							</div>
						</div>
						{/* NG IDs */}
						<div className="border-t border-gray-700 pt-4">
							<div className="mb-3 text-sm font-medium text-gray-200">
								NG ID
							</div>
							<form onSubmit={handleAddId} className="flex gap-2 mb-3">
								<input
									type="text"
									value={newId}
									onChange={(e) => setNewId(e.target.value)}
									placeholder="IDを追加..."
									className="flex-1 bg-[#333] border border-gray-600 rounded px-3 py-1 text-base focus:outline-none focus:border-red-500"
								/>
								<button
									type="submit"
									className="bg-red-600 hover:bg-red-700 p-2 rounded text-white"
								>
									<Plus size={16} />
								</button>
							</form>
							<div className="space-y-2 max-h-32 overflow-y-auto pr-1">
								{settings.ngIds.length === 0 && (
									<p className="text-gray-500 text-sm italic">登録なし</p>
								)}
								{settings.ngIds.map((id) => (
									<div
										key={id}
										className="flex justify-between items-center bg-[#333] px-3 py-2 rounded text-sm"
									>
										<span className="flex-1 truncate pr-3 font-mono text-xs opacity-70">
											{id}
										</span>
										<button
											type="button"
											onClick={() => handleDeleteId(id)}
											className="text-gray-400 hover:text-red-400"
										>
											<Trash2 size={14} />
										</button>
									</div>
								))}
							</div>
						</div>
						{/* NG Commands */}
						<div className="border-t border-gray-700 pt-4">
							<div className="mb-3 text-sm font-medium text-gray-200">
								NGコマンド
							</div>
							<form onSubmit={handleAddCommand} className="flex gap-2 mb-3">
								<input
									type="text"
									value={newCommand}
									onChange={(e) => setNewCommand(e.target.value)}
									placeholder="コマンドを追加 (例: shita)..."
									className="flex-1 bg-[#333] border border-gray-600 rounded px-3 py-1 text-base focus:outline-none focus:border-red-500"
								/>
								<button
									type="submit"
									className="bg-red-600 hover:bg-red-700 p-2 rounded text-white"
								>
									<Plus size={16} />
								</button>
							</form>
							<div className="space-y-2 max-h-32 overflow-y-auto pr-1">
								{settings.ngCommands.length === 0 && (
									<p className="text-gray-500 text-sm italic">登録なし</p>
								)}
								{settings.ngCommands.map((command) => (
									<div
										key={command}
										className="flex justify-between items-center bg-[#333] px-3 py-2 rounded text-sm"
									>
										<span className="flex-1 truncate pr-3 font-mono text-xs opacity-70">
											{command}
										</span>
										<button
											type="button"
											onClick={() => handleDeleteCommand(command)}
											className="text-gray-400 hover:text-red-400"
										>
											<Trash2 size={14} />
										</button>
									</div>
								))}
							</div>
						</div>
					</div>
				</div>

				{/* Comment Acquisition Settings */}
				<div className="bg-[#252525] p-4 rounded-lg shadow-lg">
					<div className="flex items-center gap-2 mb-4 text-indigo-400">
						<Sliders size={20} />
						<h3 className="font-bold">コメント取得設定</h3>
					</div>
					<div className="mb-4 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<label className="flex flex-col gap-2">
							<span className="text-sm font-medium text-gray-100">
								ニコニコ実況のライブ取得元
							</span>
							<select
								value={settings.liveCommentSource}
								onChange={(event) =>
									syncSettings(
										saveSettings({
											...settings,
											liveCommentSource: normalizeLiveCommentSource(
												event.target.value,
											),
										}),
									)
								}
								className="w-full rounded border border-gray-600 bg-[#333] px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none"
							>
								<option value="niconico">ニコニコ（ログアウト状態）</option>
								<option value="nx-jikkyo">nx-jikkyo</option>
							</select>
							<span className="text-xs leading-relaxed text-gray-400">
								ライブ放送にのみ適用されます。録画再生では引き続き nx-jikkyo
								を使用します。
							</span>
						</label>
					</div>

					<div className="mb-4 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<label className="flex items-center gap-2 text-sm text-gray-100">
							<input
								type="checkbox"
								checked={settings.fiveChLiveEnabled}
								onChange={(event) =>
									syncSettings(
										saveSettings({
											...settings,
											fiveChLiveEnabled: event.target.checked,
										}),
									)
								}
								className="form-checkbox h-5 w-5 shrink-0"
							/>
							ライブ視聴時に5chの実況を取得する
						</label>
					</div>

					<div className="mb-4 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<label className="flex items-center gap-2 text-sm text-gray-100">
							<input
								type="checkbox"
								checked={settings.syobocalEnabled}
								onChange={(event) =>
									syncSettings(
										saveSettings({
											...settings,
											syobocalEnabled: event.target.checked,
										}),
									)
								}
								className="form-checkbox h-5 w-5 shrink-0"
							/>
							しょぼかるから番組情報を取得する
						</label>
						<p className="mt-2 text-xs leading-relaxed text-gray-400">
							同一内容の他局・過去放送を検索して、コメントを取得します。
						</p>
						<label className="mt-3 flex flex-col gap-2 text-sm text-gray-100">
							過去放送の追加セッション数の上限
							<input
								type="number"
								min={0}
								max={Number.MAX_SAFE_INTEGER}
								step={1}
								value={numericDrafts.replaySessionLimit}
								disabled={!settings.syobocalEnabled}
								onChange={(event) =>
									handleNumericDraftChange(
										"replaySessionLimit",
										event.target.value,
									)
								}
								onBlur={() => commitNumericSetting("replaySessionLimit")}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										commitNumericSetting("replaySessionLimit");
									}
								}}
								className="w-full rounded border border-gray-600 bg-[#333] px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
							/>
							<span className="text-xs leading-relaxed text-gray-400">
								新しい放送から順に取得します。再生対象自身は含みません。0にすると追加の過去放送を取得しません。
							</span>
						</label>
					</div>
					<form
						className="mb-4 rounded-md border border-gray-700 bg-[#1f1f1f] p-3"
						onSubmit={(event) => {
							event.preventDefault();
							syncSettings(
								saveSettings({
									...settings,
									miyouEmail: miyouEmail.trim(),
									miyouPassword,
								}),
							);
						}}
					>
						<label className="flex items-center gap-2 text-sm text-gray-100">
							<input
								type="checkbox"
								checked={settings.miyouEnabled}
								onChange={() =>
									syncSettings(
										saveSettings({
											...settings,
											miyouEnabled: !settings.miyouEnabled,
										}),
									)
								}
								className="form-checkbox h-5 w-5 shrink-0"
							/>
							録画再生時に2chの過去ログを取得する
						</label>
						<p className="mt-2 text-xs leading-relaxed text-gray-400">
							過去ログの取得にはモリタポアカウントが必要です。
						</p>
						<div className="mt-3 grid gap-3 sm:grid-cols-2">
							<label className="flex flex-col gap-2">
								<span className="text-sm text-gray-200">
									モリタポのメールアドレス
								</span>
								<input
									type="email"
									value={miyouEmail}
									onChange={(event) => setMiyouEmail(event.target.value)}
									className="w-full rounded border border-gray-600 bg-[#333] px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none"
								/>
							</label>
							<label className="flex flex-col gap-2">
								<span className="text-sm text-gray-200">
									モリタポのパスワード
								</span>
								<input
									type="password"
									value={miyouPassword}
									onChange={(event) => setMiyouPassword(event.target.value)}
									className="w-full rounded border border-gray-600 bg-[#333] px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none"
								/>
							</label>
						</div>
						<button
							type="submit"
							className="mt-3 rounded bg-indigo-600 px-3 py-2 text-sm text-white hover:bg-indigo-500"
						>
							2ch設定を保存
						</button>
					</form>
				</div>

				{/* Chapter Settings */}
				<div className="bg-[#252525] p-4 rounded-lg shadow-lg">
					<div className="flex items-center gap-2 mb-4 text-indigo-400">
						<Sliders size={20} />
						<h3 className="font-bold">チャプター設定</h3>
					</div>
					<div className="grid gap-3 sm:grid-cols-2">
						{NUMERIC_SETTING_FIELDS.map((field) => (
							<label
								key={field.key}
								className="flex flex-col gap-2 rounded-md border border-gray-700 bg-[#1f1f1f] p-3"
							>
								<div>
									<div className="text-sm font-medium text-gray-100">
										{field.label}
									</div>
									<div className="mt-1 text-xs leading-relaxed text-gray-400">
										{field.description}
									</div>
								</div>
								<input
									type="number"
									inputMode="numeric"
									min={field.min}
									max={field.max}
									step={field.step}
									value={numericDrafts[field.key]}
									onChange={(e) =>
										handleNumericDraftChange(field.key, e.target.value)
									}
									onBlur={() => commitNumericSetting(field.key)}
									onKeyDown={(e) => {
										if (e.key !== "Enter") {
											return;
										}
										e.preventDefault();
										commitNumericSetting(field.key);
										e.currentTarget.blur();
									}}
									className="w-full rounded border border-gray-600 bg-[#333] px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none"
								/>
								<div className="text-[11px] text-gray-500">
									範囲: {field.min} - {field.max}
								</div>
							</label>
						))}
					</div>
				</div>

				{/* Debug Settings */}
				<div className="rounded-lg bg-[#252525] p-4 shadow-lg">
					<div className="mb-4 flex items-center gap-2 text-indigo-400">
						<Sliders size={20} />
						<h3 className="font-bold">デバッグ設定</h3>
					</div>
					<label className="flex items-start gap-2 rounded-md border border-gray-700 bg-[#1f1f1f] p-3">
						<input
							type="checkbox"
							checked={settings.showFrameRate}
							onChange={() =>
								syncSettings(
									saveSettings({
										...settings,
										showFrameRate: !settings.showFrameRate,
									}),
								)
							}
							className="form-checkbox mt-0.5 h-5 w-5 shrink-0"
						/>
						<span>
							<span className="block text-sm font-medium text-gray-100">
								描画FPSを表示する
							</span>
						</span>
					</label>
				</div>
				<LicenseNotice />
			</div>
		</div>
	);
}
