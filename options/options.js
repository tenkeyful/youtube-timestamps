/**
 * @fileoverview Options page: shows every setting with its default value and saves each change as it is made.
 * Settings go to storage.sync; the Data API key and the last-scan status stay in storage.local. A control that equals
 * its default is saved by removing its key, so a default changed in a later version also reaches people who never
 * touched the setting.
 * Runs in: options/options.html. It reads and writes the keys that background.js and content.js read.
 * Sections: defaults, reading and writing controls, controls outside the settings table, fetch status and saved
 * scans, saving and restoring.
 * Keep in sync: DEFAULTS must match what the other scripts assume when a key is missing (loadFetchSettings in
 * background.js, DEFAULT_SCAN_LIMIT in youtubei.js, ttlMs in cache.js, the settings block in content.js).
 */

let saveTimeout = null; // the pending autosave
const $ = (id) => document.getElementById(id);

// ---- Defaults ----
// The single list of every setting and its default, and how each control is shown and checked.

// Every setting and its default, in the form it is stored in. null = no value (off, automatic or no cap).
// The other scripts use the same values when a key is absent (see Keep in sync at the top of this file).
const DEFAULTS = {
	// Comments
	fetchBackend: "innertube", // "innertube" | "dataApi"
	maxResults: 500,
	unlimitedScan: false,
	commentSort: "top", // "top" | "newest" | "both"
	excludeReplies: false,
	quotaBudget: null,
	dataApiSearch: false,
	cacheTtl: "1d", // "off" | "1h" | "6h" | "1d" | "1w"
	// Display
	authorNameMode: "handle", // "handle" | "display" | "both"
	showLikes: false,
	showReplies: false,
	showPublished: false,
	showBadges: false,
	verifiedBadgeStyle: "classic", // "classic" | "new": which Verified badge design to draw
	previewPlacement: "above", // "above" | "right" | "left" of YouTube's thumbnail tooltip
	previewFallback: "above", // "above" | "opposite": used when the chosen side has no room
	previewWidth: null, // px (null = as wide as YouTube's own thumbnail preview)
	previewMaxHeight: 200, // px, the card's cap; the comment text scrolls beyond it
	hoverRadius: 8, // px: how close, sideways, the cursor must be to a dot to hover it
	hoverReachAbove: 24, // px: how far above the progress bar the cursor still hovers it
	// Overlays
	maxConcurrentOverlays: 3,
	overlayCrowdLimit: null, // a moment with more comments than this shows no overlays (null = never skip)
	overlayDuration: 4000, // ms (the page shows seconds)
	overlayOpacity: 1,
	overlayPosition: "top-left",
	overlayAnimationAxis: "vertical", // "vertical" | "horizontal"
	overlayWidthMode: "uniform", // "uniform" | "fit"
	overlaySize: 100, // %
	fullscreenOverlaySize: null, // % (null = scales with the player)
	// Filters
	hideStampsMinTimestamps: null,
	hideOverlaysMinTimestamps: null,
};

// How each setting is shown and checked. id = the control's id, which is also the storage key.
//   choice: a <select> limited to `choices`    int / float: a number input limited to min..max (empty = default)
//   check: a checkbox                           toStored / fromStored: control value <-> stored value
//   empty: placeholder shown when the default is "no value"
const FIELDS = [
	{ id: "fetchBackend", type: "choice", choices: ["innertube", "dataApi"] },
	{ id: "maxResults", type: "int", min: 1 },
	{ id: "unlimitedScan", type: "check" },
	{ id: "commentSort", type: "choice", choices: ["top", "newest", "both"] },
	{
		id: "excludeReplies",
		type: "choice",
		choices: ["include", "exclude"],
		toStored: (v) => v === "exclude",
		fromStored: (v) => (v ? "exclude" : "include"),
	},
	{ id: "quotaBudget", type: "int", min: 10, empty: "no cap" },
	{ id: "dataApiSearch", type: "check" },
	{
		id: "cacheTtl",
		type: "choice",
		choices: ["off", "1h", "6h", "1d", "1w"],
	},
	{
		id: "authorNameMode",
		type: "choice",
		choices: ["handle", "display", "both"],
	},
	{ id: "showLikes", type: "check" },
	{ id: "showReplies", type: "check" },
	{ id: "showPublished", type: "check" },
	{ id: "showBadges", type: "check" },
	{ id: "verifiedBadgeStyle", type: "choice", choices: ["classic", "new"] },
	{
		id: "previewPlacement",
		type: "choice",
		choices: ["above", "right", "left"],
	},
	{ id: "previewFallback", type: "choice", choices: ["above", "opposite"] },
	// Keep in sync: content.js checks the same ranges again for the four numbers below.
	{ id: "previewWidth", type: "int", min: 150, max: 800, empty: "automatic" },
	{ id: "previewMaxHeight", type: "int", min: 100, max: 500 },
	{ id: "hoverRadius", type: "int", min: 2, max: 30 },
	{ id: "hoverReachAbove", type: "int", min: 0, max: 80 },
	{ id: "maxConcurrentOverlays", type: "int", min: 1 },
	// Keep in sync: content.js checks the same range again.
	{ id: "overlayCrowdLimit", type: "int", min: 2, max: 1000, empty: "off" },
	{
		id: "overlayDuration",
		type: "int",
		min: 1, // seconds
		toStored: (seconds) => seconds * 1000,
		fromStored: (ms) => ms / 1000,
	},
	{
		id: "overlayOpacity",
		type: "float",
		min: 0.1,
		max: 1,
		valueLabel: "overlayOpacityValue",
	},
	{
		id: "overlayPosition",
		type: "choice",
		choices: [
			"top-left",
			"top-center",
			"top-right",
			"bottom-left",
			"bottom-center",
			"bottom-right",
		],
	},
	{
		id: "overlayAnimationAxis",
		type: "choice",
		choices: ["vertical", "horizontal"],
	},
	{ id: "overlayWidthMode", type: "choice", choices: ["uniform", "fit"] },
	{ id: "overlaySize", type: "int", min: 50, max: 200 },
	{
		id: "fullscreenOverlaySize",
		type: "int",
		min: 50,
		max: 400,
		empty: "auto",
	},
	{ id: "hideStampsMinTimestamps", type: "int", min: 2, empty: "off" },
	{ id: "hideOverlaysMinTimestamps", type: "int", min: 2, empty: "off" },
];

// ---- Reading and writing controls ----
// Moving values between the page's controls and the stored settings, with the checks that decide whether a value may
// be saved.

/** The control's value for a stored value. */
function toControl(field, stored) {
	return field.fromStored ? field.fromStored(stored) : stored;
}

/**
 * A control's current value as { ok, value }, with value in stored form. A number box left empty means the default.
 * ok is false when the control holds something the setting does not allow.
 */
function readField(field) {
	const el = $(field.id);
	if (field.type === "check") return { ok: true, value: el.checked };
	if (field.type === "choice") {
		if (!field.choices.includes(el.value)) return { ok: false };
		return {
			ok: true,
			value: field.toStored ? field.toStored(el.value) : el.value,
		};
	}
	const raw = el.value.trim();
	if (raw === "") return { ok: true, value: DEFAULTS[field.id] };
	const n = field.type === "int" ? parseInt(raw, 10) : parseFloat(raw);
	const inRange =
		Number.isFinite(n) &&
		n >= field.min &&
		(field.max === undefined || n <= field.max);
	if (!inRange) return { ok: false };
	return { ok: true, value: field.toStored ? field.toStored(n) : n };
}

/** Puts a stored value into its control. A missing or unusable value shows the default instead. */
function writeField(field, stored) {
	const el = $(field.id);
	const set = (value) => {
		const shown = toControl(field, value);
		if (field.type === "check") el.checked = shown === true;
		else el.value = shown === null ? "" : String(shown);
	};
	const isNumber = field.type === "int" || field.type === "float";
	if (isNumber && typeof stored !== "number") stored = undefined;
	set(stored === undefined ? DEFAULTS[field.id] : stored);
	if (stored !== undefined && !readField(field).ok) set(DEFAULTS[field.id]);
	if (field.valueLabel) $(field.valueLabel).textContent = el.value;
}

/**
 * Marks the default in each dropdown, fills the "empty means ..." placeholders and the "Default: ..." hints. Safe to
 * call twice.
 */
function showDefaults() {
	for (const field of FIELDS) {
		const el = $(field.id);
		const shown = toControl(field, DEFAULTS[field.id]);
		if (el.tagName === "SELECT") {
			for (const option of el.options) {
				if (option.value === shown && !option.textContent.endsWith("(default)"))
					option.textContent += " (default)";
			}
		} else if (field.empty) {
			el.placeholder = field.empty;
		}
	}
	for (const note of document.querySelectorAll("[data-default]")) {
		const field = FIELDS.find((f) => f.id === note.dataset.default);
		note.textContent = String(toControl(field, DEFAULTS[field.id]));
	}
}

/**
 * Reads every control as { payload, removals }: the settings that differ from their default, and the keys to delete
 * because they are back at the default. null when a control holds an invalid value, in which case nothing is saved.
 */
function collectSettings() {
	const payload = {};
	const removals = [];
	for (const field of FIELDS) {
		const result = readField(field);
		if (!result.ok) return null;
		if (result.value === DEFAULTS[field.id]) removals.push(field.id);
		else payload[field.id] = result.value;
	}
	return { payload, removals };
}

// ---- Controls outside the settings table ----
// The API key, which is kept on this device only, controls that depend on other controls (the Data API cards, the
// preview fallback), and the saved-scan storage names.

// Keep in sync: the same two key names are in background/cache.js (this page cannot import it).
const CACHE_PREFIX = "scanCache:";
const CACHE_INDEX_KEY = "scanCacheIndex";

/**
 * Saves the API key. It is a secret, so it goes to storage.local and is never synced to other devices; an empty box
 * removes it.
 */
async function persistLocalFields() {
	const key = document.getElementById("dataApiKey").value.trim();
	if (key) await browser.storage.local.set({ dataApiKey: key });
	else await browser.storage.local.remove("dataApiKey");
}

/**
 * Shows the Data API cards only when the Data API is chosen, greys out "Max comments" while "No limit" is ticked, and
 * greys out the preview fallback while the preview position is "above" (it only matters for right and left).
 */
function syncSourceControls() {
	const dataApi = document.getElementById("fetchBackend").value === "dataApi";
	for (const card of document.querySelectorAll(".data-api-only")) {
		card.style.display = dataApi ? "" : "none";
	}
	document.getElementById("maxResults").disabled =
		document.getElementById("unlimitedScan").checked;
	document.getElementById("previewFallback").disabled =
		document.getElementById("previewPlacement").value === "above";
}

// ---- Fetch status and saved-scan display ----
// The "Last scan" line and the Saved scans card, both built from what background.js stored.

// How a scan ended, worded for the "Last scan" line; the keys are the `stopped` values that background.js stores.
const STOP_TEXT = {
	end: "reached the end of the comments",
	limit: "stopped at the scan limit",
	budget: "stopped at the quota budget",
	aborted: "stopped because you left the video",
	error: "stopped by an error",
};

// A number with thousands separators
const fmt = (n) => Number(n).toLocaleString("en");

/** How long ago something happened, in words: "just now", "5 min ago", "3 h ago", "4 days ago". */
function ageText(ms) {
	const minutes = Math.round(ms / 60000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}

/**
 * The "Last scan" line, built from the status that background.js saved (writeStatus): which backend and order, how
 * much was read, what it cost and how it ended, plus a note when the add-on had to use something other than what the
 * settings asked for.
 */
function describeFetchStatus(status, now = Date.now()) {
	if (!status || typeof status !== "object") return "";
	const search = status.mode === "search";
	let head = `Last scan: ${status.backend === "dataApi" ? "Data API" : "Innertube"}`;
	if (search) head += " timestamp search";
	else if (status.sort === "both") head += " (Top + Newest)";
	else if (status.sort === "newest") head += " (Newest)";
	const parts = [head];
	if (status.fromCache && status.cachedAt)
		parts.push(`from a saved scan (${ageText(now - status.cachedAt)})`);
	parts.push(`${fmt(status.scanned ?? 0)} comments scanned`);
	// the total counts replies too, so it is only context, not a percentage
	if (Number.isFinite(status.total))
		parts.push(
			`the video has about ${fmt(status.total)} in total, with replies`,
		);
	if (search && status.termsTotal)
		parts.push(
			`searched ${fmt(status.termsSearched)} of ${fmt(status.termsTotal)} timestamps`,
		);
	parts.push(`${fmt(status.timestamps ?? 0)} timestamps found`);
	if (!status.fromCache && status.backend === "dataApi" && status.units > 0) {
		parts.push(
			`${fmt(status.units)} quota units${status.quotaBudget ? ` of ${fmt(status.quotaBudget)}` : ""}`,
		);
	}
	if (status.fromCache && status.savedUnits)
		parts.push(
			`this visit cost no quota (the scan itself cost ${fmt(status.savedUnits)} units)`,
		);
	if (STOP_TEXT[status.stopped]) parts.push(STOP_TEXT[status.stopped]);
	if (status.error) parts.push(`(${status.error})`);
	let text = parts.join(" · ");
	if (status.requestedSort === "newest" && status.sort === "top")
		text +=
			" — Newest first was not available from YouTube for this video, so Top comments were scanned.";
	if (
		status.requestedSort === "both" &&
		status.sort === "top" &&
		!search &&
		(status.stopped === "limit" || status.stopped === "budget")
	)
		text +=
			" — Newest first was not available from YouTube for this video, so only the Top half was scanned.";
	if (
		status.requestedSearch &&
		status.requestedBackend === "dataApi" &&
		!search &&
		!status.fromCache &&
		status.backend === "dataApi"
	)
		text +=
			" — Timestamp search needs the video's length, which the API did not give, so a normal scan was used.";
	if (status.missingKey)
		text +=
			" — Data API is selected but no key is saved, so Innertube was used.";
	else if (status.fellBack)
		text += ` — the Data API did not work (${status.dataApiError}), so Innertube was used.`;
	return text;
}

/** How much is saved, for the Saved scans card: "Saved: 3 videos, about 1.2 MB." or "Nothing saved yet." */
async function describeCache() {
	const { [CACHE_INDEX_KEY]: index } =
		await browser.storage.local.get(CACHE_INDEX_KEY);
	const entries = Object.values(
		index && typeof index === "object" ? index : {},
	);
	if (entries.length === 0) return "Nothing saved yet.";
	const bytes = entries.reduce((sum, e) => sum + (e.bytes || 0), 0);
	const size =
		bytes >= 100 * 1024
			? `${(bytes / 1048576).toFixed(1)} MB`
			: `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `Saved: ${entries.length} video${entries.length === 1 ? "" : "s"}, about ${size}.`;
}

/**
 * Deletes every saved scan and the index, and says how many were removed. cache.js has its own clearCache; this page
 * cannot import it.
 */
async function clearSavedScans() {
	const all = await browser.storage.local.get(null);
	const keys = Object.keys(all).filter(
		(k) => k.startsWith(CACHE_PREFIX) || k === CACHE_INDEX_KEY,
	);
	if (keys.length) await browser.storage.local.remove(keys);
	const count = keys.filter((k) => k.startsWith(CACHE_PREFIX)).length;
	document.getElementById("cacheStatus").textContent =
		`Cleared ${count} saved scan${count === 1 ? "" : "s"}.`;
}

// ---- Saving and restoring ----
// Autosave when a control changes, loading the saved values on start-up, and wiring the controls together.

/**
 * Saves the settings half a second after the last change. An invalid value saves nothing; a setting at its default is
 * saved by removing its key.
 */
function debouncedSave() {
	if (saveTimeout) clearTimeout(saveTimeout);
	saveTimeout = setTimeout(async () => {
		const settings = collectSettings();
		if (!settings) return; // a control holds an invalid value: keep what is saved
		try {
			if (settings.removals.length)
				await browser.storage.sync.remove(settings.removals);
			if (Object.keys(settings.payload).length)
				await browser.storage.sync.set(settings.payload);
			await persistLocalFields();
		} catch (err) {}
	}, 500);
}

/** Fills every control from storage. A setting that is not saved, or not usable, shows its default. */
async function restoreOptions() {
	try {
		const items = await browser.storage.sync.get(FIELDS.map((f) => f.id));
		const local = await browser.storage.local.get([
			"dataApiKey",
			"lastFetchStatus",
		]);
		for (const field of FIELDS) writeField(field, items[field.id]);
		$("dataApiKey").value = local.dataApiKey ?? "";
		$("fetchStatus").textContent = describeFetchStatus(local.lastFetchStatus);
		$("cacheStatus").textContent = await describeCache();
		syncSourceControls();
	} catch (err) {}
}

// Start-up: mark the defaults, fill the controls, then save on every change. A number box left empty gets its default
// back when it loses focus.
document.addEventListener("DOMContentLoaded", () => {
	showDefaults();
	restoreOptions();

	for (const field of FIELDS) {
		const el = $(field.id);
		if (field.type === "int" || field.type === "float") {
			// leaving a number box empty puts its default back (unless the default is "no value")
			el.addEventListener("change", () => {
				if (el.value.trim() === "" && DEFAULTS[field.id] !== null)
					writeField(field, DEFAULTS[field.id]);
			});
		}
		if (field.valueLabel) {
			el.addEventListener("input", () => {
				$(field.valueLabel).textContent = el.value;
			});
		}
		el.addEventListener("input", debouncedSave);
		el.addEventListener("change", debouncedSave);
	}
	$("dataApiKey").addEventListener("input", debouncedSave);
	$("dataApiKey").addEventListener("change", debouncedSave);

	for (const id of ["fetchBackend", "unlimitedScan", "previewPlacement"]) {
		$(id).addEventListener("change", syncSourceControls);
	}
	$("clearCache").addEventListener("click", clearSavedScans);
});
