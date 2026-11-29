/**
 * @fileoverview Background script: answers the page's requests for a video's timestamp comments. It runs one scan job
 * per video (with youtubei.js or dataapi.js), saves finished scans (cache.js), and pushes fuller results to the tab
 * while a scan is still running.
 * Runs in: the background page (a module). Used by: content/content.js, which sends fetchTimeComments,
 * releaseTimeComments and keepAlive, and receives timeCommentsUpdate.
 * Sections: messages from the page, fetch jobs, progressive updates, from comments to entries, author display names.
 * Keep in sync: the defaults used here when a setting is missing (limit, order, replies, saved-scan lifetime) are
 * also written out as DEFAULTS in options/options.js.
 */

import * as youtubei from "./youtubei.js";
import * as dataapi from "./dataapi.js";
import * as cache from "./cache.js";
import { getTimestampContexts } from "./timestamps.js";

// ---- Messages from the page ----
// Requests from content/content.js: fetchTimeComments starts or joins a scan, releaseTimeComments says the tab left
// the video, keepAlive says the tab still waits for a running scan.

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
	if (request.type === "fetchTimeComments") {
		fetchTimeComments(request.videoId, sender.tab?.id)
			.then(sendResponse)
			.catch((e) => {
				console.error(e);
				// Always answer, otherwise the content script waits forever and looks dead
				sendResponse(null);
			});
		return true;
	}
	if (request.type === "releaseTimeComments") {
		releaseJob(request.videoId, sender.tab?.id);
	}
	if (request.type === "keepAlive") {
		// Keeps Firefox from suspending this page mid-scan; the answer tells the page if the scan was lost.
		const job = jobs.get(request.videoId);
		if (job) attachTab(job, sender.tab?.id);
		sendResponse({ alive: !!job, done: !!job?.done });
	}
});

const DISPLAY_NAME_CONCURRENCY = 6;
const DISPLAY_NAME_DEADLINE_MS = 4000; // never hold the comments back longer than this for names
const DISPLAY_NAME_TIMEOUT_MS = 8000; // per request
const DISPLAY_NAME_TTL_MS = 24 * 60 * 60 * 1000;
const DISPLAY_NAME_FAILURE_TTL_MS = 5 * 60 * 1000;
const displayNameCache = new Map(); // channelId -> { name | null, at }

// ---- Fetch jobs ----
// A scan runs as a job that outlives the request: the page gets a first answer within timing.firstResponseMs, then
// fuller snapshots are pushed. Finished jobs are kept for a while so going back to a video is instant.

export const timing = {
	firstResponseMs: 15000,
	pushBaseIntervalMs: 3000,
	pushMaxIntervalMs: 20000,
	finishedJobTtlMs: 30 * 60 * 1000,
	orphanGraceMs: 60 * 1000, // nobody watching this video any more: stop after this
	keepAliveMs: 20 * 1000,
};
const STATUS_KEY = "lastFetchStatus"; // browser.storage.local, shown on the options page
const MAX_JOBS = 6;
// The experimental timestamp search spends one request per possible timestamp, so unless the user
// set a budget it gets a modest one instead of none
const DEFAULT_SEARCH_BUDGET = 500;

const jobs = new Map(); // videoId -> job

/**
 * Reads the scan settings from storage and fills in the default for any that is missing or invalid. Keep in sync: the
 * defaults here must match DEFAULTS in options/options.js.
 */
async function loadFetchSettings() {
	const sync = await browser.storage.sync.get([
		"maxResults",
		"unlimitedScan",
		"excludeReplies",
		"fetchBackend",
		"commentSort",
		"quotaBudget",
		"dataApiSearch",
		"cacheTtl",
	]);
	const local = await browser.storage.local.get(["dataApiKey"]);
	// An unset or invalid limit means the default: it must never mean "fetch nothing"
	const limit =
		sync.unlimitedScan === true
			? Infinity
			: Number.isInteger(sync.maxResults) && sync.maxResults >= 1
				? sync.maxResults
				: youtubei.DEFAULT_SCAN_LIMIT;
	const key =
		typeof local.dataApiKey === "string" ? local.dataApiKey.trim() : "";
	const wantsDataApi = sync.fetchBackend === "dataApi";
	const backend = wantsDataApi && key ? "dataApi" : "innertube";
	return {
		backend,
		missingKey: wantsDataApi && !key,
		key,
		limit,
		excludeReplies: !!sync.excludeReplies,
		// "top" (default), "newest", or "both" (half of the limit from each)
		sort:
			sync.commentSort === "newest" || sync.commentSort === "both"
				? sync.commentSort
				: "top",
		// quota units one scan may spend; only the Data API has quota
		quotaBudget:
			Number.isInteger(sync.quotaBudget) && sync.quotaBudget >= 10
				? sync.quotaBudget
				: null,
		searchMode: backend === "dataApi" && sync.dataApiSearch === true,
		cacheTtlMs: cache.ttlMs(sync.cacheTtl),
	};
}

/**
 * What a scan's result depends on, as one string (the API key only as a fingerprint). The cache lifetime is left out
 * on purpose: changing it should not throw away saved scans.
 */
function settingsSignature(settings) {
	return [
		settings.backend,
		cache.fingerprint(settings.key),
		String(settings.limit),
		settings.excludeReplies,
		settings.sort,
		settings.quotaBudget,
		settings.searchMode,
	].join("|");
}

/**
 * Answers the page's request for a video's comments by reusing a running or finished job, else a saved scan, else
 * starting a new scan. It replies when the scan ends or after timing.firstResponseMs, whichever comes first, with {
 * comments, done }; the rest follows as pushes. Returns null when the scan failed with nothing found, so the page
 * tries again later.
 */
async function fetchTimeComments(videoId, tabId) {
	const settings = await loadFetchSettings();
	const signature = settingsSignature(settings);

	let job = jobs.get(videoId);
	if (job && !jobIsUsable(job, settings)) {
		discardJob(job);
		job = null;
	}
	if (!job && settings.cacheTtlMs > 0) {
		// A scan saved earlier (even before Firefox was restarted) costs no requests at all
		const record = await cache.loadCached(
			videoId,
			signature,
			settings.cacheTtlMs,
		);
		const current = jobs.get(videoId); // another request may have started one while we looked
		if (current && jobIsUsable(current, settings)) job = current;
		else if (record) job = jobFromCache(videoId, settings, record);
	}
	if (!job) job = startJob(videoId, settings);
	attachTab(job, tabId);

	await Promise.race([job.finished, sleep(timing.firstResponseMs)]);

	if (job.failed && job.entries.length === 0) {
		discardJob(job);
		return null; // the page retries later
	}
	job.firstResponseSent = true;
	return { comments: await snapshot(job), done: job.done };
}

/**
 * Whether an existing job can answer this request: made with the same settings, not stopped, not a total failure,
 * and, if finished, not older than timing.finishedJobTtlMs.
 */
function jobIsUsable(job, settings) {
	if (job.signature !== settingsSignature(settings)) return false;
	if (job.aborted) return false;
	if (job.failed && job.entries.length === 0) return false;
	return !job.done || Date.now() - job.finishedAt < timing.finishedJobTtlMs;
}

/**
 * Creates and registers an empty job for a video, first forgetting the oldest finished jobs so a long session does
 * not pile up memory.
 */
function makeJob(videoId, settings) {
	while (jobs.size >= MAX_JOBS) {
		const oldest =
			[...jobs.values()].find((j) => j.done) || jobs.values().next().value;
		discardJob(oldest);
	}
	const job = {
		videoId,
		signature: settingsSignature(settings),
		settings,
		tabs: new Set(),
		entries: [],
		stampComments: [], // the comments that have a timestamp, once each: what the cache keeps
		seen: new Set(),
		scanned: 0,
		units: 0,
		total: null,
		mode: "scan",
		termsSearched: 0,
		termsTotal: 0,
		done: false,
		failed: false,
		aborted: false,
		error: null,
		stopped: null,
		usedBackend: settings.backend,
		usedSort: null,
		fellBack: false,
		fromCache: false,
		cachedAt: 0,
		controller: new AbortController(),
		finishedAt: 0,
		firstResponseSent: false,
		orphanTimer: null,
		pushTimer: null,
		pushing: false,
		dirty: false,
		lastPushAt: 0,
	};
	jobs.set(videoId, job);
	return job;
}

/** Creates a job and starts scanning in the background. job.finished is a promise that never rejects. */
function startJob(videoId, settings) {
	const job = makeJob(videoId, settings);
	job.finished = runJob(job); // never rejects
	return job;
}

/** Rebuilds a finished job from a saved record: the page gets its answer at once and nothing is fetched. */
function jobFromCache(videoId, settings, record) {
	const job = makeJob(videoId, settings);
	for (const comment of record.comments) {
		const entries = commentToEntries(comment);
		if (!entries.length) continue; // the timestamp rules changed since it was saved
		job.entries.push(...entries);
		job.stampComments.push(comment);
		if (comment.commentId) job.seen.add(comment.commentId);
	}
	const meta = record.meta || {};
	Object.assign(job, {
		done: true,
		fromCache: true,
		cachedAt: record.savedAt,
		scanned: meta.scanned || 0,
		stopped: meta.stopped || "end",
		usedSort: meta.sort || null,
		usedBackend: meta.backend || settings.backend,
		total: meta.total ?? null,
		mode: meta.mode || "scan",
		termsSearched: meta.termsSearched || 0,
		termsTotal: meta.termsTotal || 0,
		units: 0, // this visit cost nothing
		savedUnits: meta.units || 0,
		finishedAt: Date.now(),
		finished: Promise.resolve(),
	});
	writeStatus(job);
	return job;
}

/**
 * How many quota units one scan may spend: the user's budget, else a modest default for the experimental timestamp
 * search, else no cap.
 */
function unitBudgetFor(settings) {
	if (settings.quotaBudget) return settings.quotaBudget;
	return settings.searchMode ? DEFAULT_SEARCH_BUDGET : undefined;
}

/**
 * One scan with one backend. "Both orders" splits the limit and the unit budget between Top and Newest, and only
 * fetches Newest when the Top half ran into its limit.
 */
async function scan(job, backend, onBatch) {
	const s = job.settings;
	const run = (extra) =>
		backend === "dataApi"
			? dataapi.fetchComments(job.videoId, {
					...s,
					unitBudget: unitBudgetFor(s),
					...extra,
					signal: job.controller.signal,
					onBatch,
				})
			: youtubei.fetchComments(job.videoId, {
					...s,
					...extra,
					signal: job.controller.signal,
					onBatch,
				});

	if (s.sort !== "both" || !Number.isFinite(s.limit) || s.searchMode) {
		return run({ sort: s.sort === "both" ? "top" : s.sort });
	}

	const budget = unitBudgetFor(s);
	const topLimit = Math.ceil(s.limit / 2);
	const first = await run({
		sort: "top",
		limit: topLimit,
		unitBudget: budget ? Math.ceil(budget / 2) : undefined,
	});
	// Only a scan that ran into its half-limit or half-budget has anything left to balance. The
	// whole video read, an error, or an interruption is the final answer.
	if (first.stopped !== "limit" && first.stopped !== "budget") return first;

	const second = await run({
		sort: "newest",
		strictSort: true,
		limit: s.limit - topLimit,
		unitBudget: budget ? Math.max(1, budget - (first.units || 0)) : undefined,
	});
	const newestRead = second.sort === "newest";
	return {
		scanned: first.scanned + second.scanned,
		// when Newest was not available only half of the limit was used: say how the Top part ended
		stopped: newestRead ? second.stopped : first.stopped,
		error: first.error || second.error,
		sort: newestRead ? "both" : "top",
		units: (first.units || 0) + (second.units || 0),
		total: first.total ?? second.total ?? null,
		mode: "scan",
		termsSearched: 0,
		termsTotal: 0,
	};
}

/**
 * Runs a job's whole scan: feeds each batch of comments into the job, falls back to Innertube when the Data API key
 * is bad or the quota is gone before anything was read, then records how it ended. Never throws.
 */
async function runJob(job) {
	const stopKeepAlive = keepAlive();
	const onBatch = (batch) => {
		for (const comment of batch) {
			if (comment.commentId && job.seen.has(comment.commentId)) continue;
			if (comment.commentId) job.seen.add(comment.commentId);
			const entries = commentToEntries(comment);
			if (!entries.length) continue; // no timestamp: nothing to keep
			job.entries.push(...entries);
			job.stampComments.push(comment);
		}
		schedulePush(job);
	};

	try {
		let result = await scan(job, job.settings.backend, onBatch);
		// A bad key or an exhausted quota before anything was read: do the work with Innertube
		// instead of showing nothing, and say so on the options page.
		if (
			job.settings.backend === "dataApi" &&
			job.entries.length === 0 &&
			result.scanned === 0 &&
			(result.error === "keyInvalid" || result.error === "quotaExceeded")
		) {
			job.fellBack = true;
			job.usedBackend = "innertube";
			job.dataApiError = result.error;
			result = await scan(job, "innertube", onBatch);
		}
		job.scanned = result.scanned;
		job.usedSort = result.sort;
		job.stopped = result.stopped;
		job.error = result.error;
		job.units = result.units || 0;
		job.total = result.total ?? null;
		job.mode = result.mode || "scan";
		job.termsSearched = result.termsSearched || 0;
		job.termsTotal = result.termsTotal || 0;
		if (result.stopped === "aborted") job.aborted = true;
		job.done = true;
	} catch (e) {
		if (job.controller.signal.aborted) {
			job.aborted = true;
		} else {
			console.error(e);
			job.failed = true;
			job.error = String(e?.message || e);
		}
		job.done = job.entries.length > 0 && !job.aborted;
	} finally {
		stopKeepAlive();
		job.finishedAt = Date.now();
		writeStatus(job);
		saveToCache(job);
		if (job.firstResponseSent && !job.aborted) schedulePush(job, true);
	}
}

/** Saves a scan that ended normally; interrupted or partly failed scans are not saved. Not awaited. */
function saveToCache(job) {
	const ttl = job.settings.cacheTtlMs;
	if (!(ttl > 0) || job.fromCache) return;
	if (!job.done || job.aborted || job.failed || job.error) return;
	cache
		.saveCached(
			{
				videoId: job.videoId,
				signature: job.signature,
				comments: job.stampComments,
				meta: {
					scanned: job.scanned,
					stopped: job.stopped,
					sort: job.usedSort,
					backend: job.usedBackend,
					total: job.total,
					units: job.units,
					mode: job.mode,
					termsSearched: job.termsSearched,
					termsTotal: job.termsTotal,
				},
			},
			ttl,
		)
		.catch(() => {});
}

/** Stops a job's scan and forgets it. */
function discardJob(job) {
	job.aborted = true;
	job.controller.abort();
	clearTimeout(job.pushTimer);
	clearTimeout(job.orphanTimer);
	if (jobs.get(job.videoId) === job) jobs.delete(job.videoId);
}

/** Remembers that a tab is watching this job, and cancels the countdown that would stop it. */
function attachTab(job, tabId) {
	if (typeof tabId === "number") job.tabs.add(tabId);
	clearTimeout(job.orphanTimer);
	job.orphanTimer = null;
}

/** A tab no longer needs this video's job; stops it if that was the last one watching. */
function releaseJob(videoId, tabId) {
	const job = jobs.get(videoId);
	if (!job) return;
	job.tabs.delete(tabId);
	maybeOrphan(job);
}

/**
 * Nobody is looking at this video: lets a running scan go on briefly (people bounce between videos and back), then
 * stops it rather than keep spending requests or quota on it.
 */
function maybeOrphan(job) {
	if (job.done || job.tabs.size > 0 || job.orphanTimer) return;
	job.orphanTimer = setTimeout(() => {
		if (!job.done && job.tabs.size === 0) discardJob(job);
	}, timing.orphanGraceMs);
}

// ---- Progressive updates ----
// Sending fuller snapshots to the tab while a scan is still running.

/**
 * Plans the next push to the tabs: only one waits at a time, and pushes are spaced further apart the more entries
 * there are (3 s plus 5 ms per entry, at most 20 s). The final push goes out at once.
 */
function schedulePush(job, final = false) {
	if (!job.firstResponseSent || job.tabs.size === 0) return;
	if (job.pushTimer) return;
	const interval = Math.min(
		timing.pushMaxIntervalMs,
		timing.pushBaseIntervalMs + job.entries.length * 5,
	);
	const wait = final ? 0 : Math.max(0, job.lastPushAt + interval - Date.now());
	job.pushTimer = setTimeout(() => {
		job.pushTimer = null;
		pushUpdate(job);
	}, wait);
}

/**
 * Sends the current snapshot to every watching tab as timeCommentsUpdate and drops tabs that cannot be reached. A
 * push requested while one is still being sent runs again afterwards.
 */
async function pushUpdate(job) {
	if (job.pushing) {
		job.dirty = true;
		return;
	}
	job.pushing = true;
	try {
		job.lastPushAt = Date.now();
		const comments = await snapshot(job);
		for (const tabId of [...job.tabs]) {
			try {
				await browser.tabs.sendMessage(tabId, {
					type: "timeCommentsUpdate",
					videoId: job.videoId,
					comments,
					done: job.done,
				});
			} catch (e) {
				job.tabs.delete(tabId); // tab closed or navigated away
			}
		}
		maybeOrphan(job);
	} finally {
		job.pushing = false;
		if (job.dirty) {
			job.dirty = false;
			schedulePush(job, job.done);
		}
	}
}

/**
 * Backup only: an extension API call from inside the background, repeated while a scan runs. The reliable keep-alive
 * is the page's own message (see the keepAlive handler above); this guess is not verified in Firefox. Returns a
 * function that stops it.
 */
function keepAlive() {
	const timer = setInterval(() => {
		browser.runtime.getPlatformInfo().catch(() => {});
	}, timing.keepAliveMs);
	return () => clearInterval(timer);
}

/** Records how the scan went in storage.local (lastFetchStatus), for the "Last scan" line on the options page. */
function writeStatus(job) {
	const status = {
		videoId: job.videoId,
		backend: job.usedBackend,
		requestedBackend: job.settings.backend,
		missingKey: job.settings.missingKey,
		fellBack: job.fellBack,
		dataApiError: job.dataApiError || null,
		limit: Number.isFinite(job.settings.limit) ? job.settings.limit : null,
		requestedSort: job.settings.sort,
		sort: job.usedSort || job.settings.sort,
		scanned: job.scanned,
		total: job.total,
		units: job.units,
		quotaBudget: job.settings.quotaBudget,
		requestedSearch: job.settings.searchMode,
		mode: job.mode,
		termsSearched: job.termsSearched,
		termsTotal: job.termsTotal,
		fromCache: job.fromCache,
		cachedAt: job.cachedAt || null,
		savedUnits: job.savedUnits || 0,
		timestamps: job.entries.length,
		stopped: job.stopped,
		error: job.error,
		at: Date.now(),
	};
	browser.storage.local.set({ [STATUS_KEY]: status }).catch(() => {});
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- From comments to the entries the page uses ----
// Turns a scanned comment into one entry per timestamp, and trims what the page receives.

/** One entry for every timestamp in a comment, each carrying the comment's author, text, formatting and badges. */
function commentToEntries(comment) {
	const entries = [];
	for (const tsContext of getTimestampContexts(comment.text || "")) {
		entries.push({
			commentId: comment.commentId,
			authorAvatar: comment.authorAvatar,
			authorName: comment.authorName,
			timestamp: tsContext.timestamp,
			time: tsContext.time,
			text: tsContext.text,
			styles: comment.styles || [],
			emojis: comment.emojis || [],
			channelId: comment.channelId || "",
			likes: comment.likes || "",
			replies: comment.replies || "",
			published: comment.published || "",
			verified: !!comment.verified,
			creator: !!comment.creator,
			artist: !!comment.artist,
			memberBadgeUrl: comment.memberBadgeUrl || "",
			memberBadgeLabel: comment.memberBadgeLabel || "",
		});
	}
	return entries;
}

/**
 * What the page gets: everything found so far, minus the comments the user's N+ limits exclude, with display names
 * attached when asked for.
 */
async function snapshot(job) {
	const settings = await browser.storage.sync.get([
		"authorNameMode",
		"hideStampsMinTimestamps",
		"hideOverlaysMinTimestamps",
	]);

	// Drop the comments nobody wants first, so no display names are looked up for them
	const kept = excludeByTimestampCount(
		job.entries.map((entry) => ({ ...entry })),
		validTimestampLimit(settings.hideStampsMinTimestamps),
		validTimestampLimit(settings.hideOverlaysMinTimestamps),
	);

	// Display names cost one request per author, so only look them up when the user asked for
	// them, and only for authors of comments that are still in.
	if (
		settings.authorNameMode === "display" ||
		settings.authorNameMode === "both"
	) {
		await addDisplayNames(kept);
	}
	return kept;
}

/** A usable N+ limit (a whole number of at least 2), otherwise null, which means off. */
function validTimestampLimit(value) {
	return Number.isInteger(value) && value >= 2 ? value : null;
}

/**
 * Drops comments with too many timestamps (chapter lists and the like), but only when neither the progress bar nor
 * the overlays want them; a surface with no limit wants everything. The page applies each limit again on its own.
 */
function excludeByTimestampCount(timeComments, barLimit, overlayLimit) {
	if (barLimit === null || overlayLimit === null) return timeComments;

	const counts = new Map();
	for (const tc of timeComments)
		counts.set(tc.commentId, (counts.get(tc.commentId) || 0) + 1);
	return timeComments.filter((tc) => {
		const count = counts.get(tc.commentId);
		return count < barLimit || count < overlayLimit;
	});
}

// ---- Author display names ----
// YouTube's comment data only has the @handle; display names are looked up separately, and only when the user asked
// for them.

/** Adds displayName to the comments, waiting at most DISPLAY_NAME_DEADLINE_MS for the lookups. */
async function addDisplayNames(timeComments) {
	const channelIds = [
		...new Set(timeComments.map((tc) => tc.channelId).filter(Boolean)),
	];
	if (channelIds.length === 0) return;

	// Lookups that miss the deadline keep running and fill the cache for next time
	const lookups = mapLimit(
		channelIds,
		DISPLAY_NAME_CONCURRENCY,
		getChannelDisplayName,
	);
	await Promise.race([
		lookups,
		new Promise((resolve) => setTimeout(resolve, DISPLAY_NAME_DEADLINE_MS)),
	]);

	for (const tc of timeComments) {
		const name = cachedDisplayName(tc.channelId);
		if (name) tc.displayName = name;
	}
}

/**
 * A cached display name that is still fresh. null means a recent lookup found none; undefined means nothing usable is
 * cached.
 */
function cachedDisplayName(channelId) {
	const entry = displayNameCache.get(channelId);
	if (!entry) return undefined;
	const ttl = entry.name ? DISPLAY_NAME_TTL_MS : DISPLAY_NAME_FAILURE_TTL_MS;
	return Date.now() - entry.at < ttl ? entry.name : undefined;
}

/**
 * Looks up a channel's display name, which is the title at the start of its RSS feed. Failures are remembered for a
 * few minutes so a broken channel is not asked about again straight away.
 */
async function getChannelDisplayName(channelId) {
	const entry = displayNameCache.get(channelId);
	if (entry && cachedDisplayName(channelId) !== undefined) return entry.name;
	if (
		entry &&
		!entry.name &&
		Date.now() - entry.at < DISPLAY_NAME_FAILURE_TTL_MS
	)
		return null;

	let name = null;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISPLAY_NAME_TIMEOUT_MS);
	try {
		const response = await fetch(
			`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
			{ credentials: "omit", signal: controller.signal },
		);
		if (response.ok) name = parseFeedTitle(await response.text());
	} catch (e) {
		// leave name null: the handle is shown instead
	} finally {
		clearTimeout(timer);
	}
	displayNameCache.set(channelId, { name, at: Date.now() });
	return name;
}

/**
 * The first title in a channel feed (the channel's name), with any CDATA wrapper removed and entities decoded; null
 * if there is none.
 */
function parseFeedTitle(xml) {
	const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i.exec(xml);
	if (!match) return null;
	let title = match[1].trim();
	const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(title);
	if (cdata) title = cdata[1];
	title = decodeXmlEntities(title).trim();
	return title || null;
}

/**
 * Decodes the five named XML entities and numeric ones such as &#38; and &#x26;. Anything unknown is left as it is.
 */
function decodeXmlEntities(text) {
	const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
		if (body[0] === "#") {
			const code =
				body[1].toLowerCase() === "x"
					? parseInt(body.slice(2), 16)
					: parseInt(body.slice(1), 10);
			try {
				return String.fromCodePoint(code);
			} catch (e) {
				return whole;
			}
		}
		return named[body.toLowerCase()] ?? whole;
	});
}

/** Runs fn over the items with at most `limit` running at once. Never rejects: a failing item is skipped. */
async function mapLimit(items, limit, fn) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const item = items[next++];
			try {
				await fn(item);
			} catch (e) {
				/* ignore */
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	);
}