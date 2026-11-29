/**
 * @fileoverview Content script for YouTube watch pages: shows a video's timestamp comments as dots on the progress
 * bar, as a hover preview card, and as overlays that pop up during playback. The comments come from
 * background/background.js.
 * Runs in: the page, on https://www.youtube.com/*, loaded by manifest.json together with content.css and, before this
 * file, content/icons.js (the badge icons, made from SVG files by a script). It sends
 * fetchTimeComments, releaseTimeComments and keepAlive to the background and receives timeCommentsUpdate. The display
 * settings are read from storage.sync once at start-up, so a change on the options page applies after the YouTube tab
 * is reloaded.
 * Sections: overlay state, page lifecycle state, settings, page lifecycle, loading comments, page helpers, live
 * overlays, comment text, author line and overlay elements, dots on the progress bar, hover preview card, small
 * helpers, start-up.
 * Keep in sync: the starting values in the settings block are the defaults in DEFAULTS in options/options.js; the
 * timestamp rules are also in background/timestamps.js; every yts- class used here needs a rule in content.css.
 */

// ---- Overlay state ----
// What the live overlays need: the comments they may show, the overlays now on screen and the container that holds
// them.

let timeComments = []; // comments the overlays may show (after the overlay N+ filter), one entry per timestamp
let activeOverlays = []; // overlays on screen: { element, slot, commentId, timestamp, startTime, leaving }
let lastVideoTime = 0; // playback time at the previous timeupdate
const handledMoments = new Map(); // "commentId:timestamp" -> its time (s): shown or skipped, so not tried again
let overlayContainer = null; // the element inside the player that holds the overlay slots

// ---- Page lifecycle state ----
// Follows what is on screen rather than YouTube's navigation events, whose order is not reliable (for example around
// the miniplayer). These variables record what the add-on is currently showing.

const DEBUG = false; // true = log lifecycle decisions to the page console

let activeVideoId = null; // video the add-on is currently showing comments for
let commentsReady = false; // comments for activeVideoId are loaded
let dotComments = []; // what the progress bar shows
let loadToken = 0; // bumped on every (de)activation; cancels stale async work
let retryVideoId = null; // a video whose comments failed to load...
let retryAt = 0; // ...and the time before which sync() does not ask for them again
let pendingMeta = null; // { video, handler } waiting for loadedmetadata
let hoveredDot = null; // dot the preview is currently anchored to
let previewRaf = 0; // requestAnimationFrame id of the preview layout loop
let dotEntries = []; // dots on screen: { el, fraction, time, commentsAtTime, index }
let hoveredEntry = null; // dot the cursor is currently over
const hookedPlayers = new WeakSet(); // players that already have our mouse listeners
let playerObserver = null; // watches the player for our dots layer being removed
let observedPlayer = null;
let reattachQueued = false; // an ensureAttached() is already scheduled for the next frame
let builtDuration = 0; // video duration the current dots were positioned with
let awayFromWatch = false; // true while off the watch page (e.g. playing in the miniplayer)
let lastHoverLog = 0; // debug only: when a missed hover was last logged
const openCommentInNewTab = createDebouncedCommentOpener(); // middle-click on a dot
const commentCache = new Map(); // videoId -> { comments, at, complete }: lists kept in this page for a while

/** Logs to the page console, but only while DEBUG is true. */
function log(...args) {
	if (DEBUG) console.log("[youtube-timestamps]", ...args);
}

// ---- Settings (loaded from the options page) ----
// The display settings. Each starts at its default and is replaced by the saved value when that is valid; see
// optionsReady below. Keep in sync: the defaults are listed in DEFAULTS in options/options.js.

let OVERLAY_DURATION = 4000;
let MAX_CONCURRENT_OVERLAYS = 3;
// A moment where more comments than this arrive at once shows no overlays at all. null = never skip: the most liked
// ones are shown, up to MAX_CONCURRENT_OVERLAYS.
let OVERLAY_CROWD_LIMIT = null;
let OVERLAY_OPACITY = 1;
// Comments with this many timestamps or more are hidden (null = off)
let HIDE_DOTS_MIN_TIMESTAMPS = null;
let HIDE_OVERLAYS_MIN_TIMESTAMPS = null;
// Overlay placement and size
const OVERLAY_POSITIONS = [
	"top-left",
	"top-center",
	"top-right",
	"bottom-left",
	"bottom-center",
	"bottom-right",
];
let OVERLAY_POSITION = "top-left";
let OVERLAY_SCALE = 1;
let OVERLAY_SLIDE_HORIZONTAL = false; // false: slide up/down; true: slide left/right
let OVERLAY_WIDTH_FIT = false; // false: every overlay as wide as the widest; true: each fits its own text
// When overlays come and go the others glide to their new place instead of jumping
const OVERLAY_REFLOW_MS = 320;
const OVERLAY_REFLOW_EASING = "cubic-bezier(0.25, 0.46, 0.45, 0.94)";
// What is shown with each comment (all default to the original look: just the @handle)
let AUTHOR_NAME_MODE = "handle"; // 'handle' | 'display' | 'both'
let SHOW_LIKES = false;
let SHOW_REPLIES = false;
let SHOW_PUBLISHED = false;
let SHOW_BADGES = false;
// Where the hover preview sits next to YouTube's thumbnail tooltip: "above", "right" or "left". When the chosen side has
// no room inside the progress bar, PREVIEW_FALLBACK decides: "above", or "opposite" (the other side, if that fits).
// Which Verified badge to draw: "classic" (a circle with a check, still used in the comment section) or "new" (the
// scalloped one YouTube is rolling out). Both come from icons.js.
let VERIFIED_BADGE_STYLE = "classic";
let PREVIEW_PLACEMENT = "above";
let PREVIEW_FALLBACK = "above";
// Size of the hover preview. No width (null) means as wide as YouTube's own thumbnail preview, see getTooltipBgWidth.
// The height is the card's cap in px without the stats line, which adds a few pixels; the comment text scrolls beyond it.
let PREVIEW_WIDTH = null;
let PREVIEW_MAX_HEIGHT = 200;
// How close (px) the cursor must be to the dots to hover them: sideways to a dot, and above the thin progress bar
// (YouTube's own hover zone reaches well above it). The reach below the bar is fixed, see HIT_BAND_BELOW_PX.
let HOVER_RADIUS = 8;
let HOVER_REACH_ABOVE = 24;
let FULLSCREEN_SCALE = null; // explicit full screen size; null = scale automatically
// Automatic full screen scaling: overlays grow with the player so they keep about the same
// share of the screen, instead of shrinking to a corner when the video gets big.
const FULLSCREEN_AUTO_REFERENCE_HEIGHT = 540; // player height (px) at which the normal size is "100%"
const FULLSCREEN_AUTO_MAX = 3;
const OVERLAY_BOTTOM_OFFSET_MIN = 70; // px kept clear above the controls for bottom positions

/**
 * Reads the display settings once. A missing or unusable value keeps the default set above, and overlays already on
 * screen take the new opacity. Resolves when done, so activate() can wait for it; there is no change listener, so a
 * saved change applies after the tab is reloaded.
 */
const optionsReady = browser.storage.sync
	.get([
		"maxConcurrentOverlays",
		"overlayDuration",
		"overlayOpacity",
		"hideStampsMinTimestamps",
		"hideOverlaysMinTimestamps",
		"overlayPosition",
		"overlaySize",
		"fullscreenOverlaySize",
		"authorNameMode",
		"showLikes",
		"showReplies",
		"showPublished",
		"showBadges",
		"overlayWidthMode",
		"overlayAnimationAxis",
		"previewPlacement",
		"previewFallback",
		"verifiedBadgeStyle",
		"previewWidth",
		"previewMaxHeight",
		"hoverRadius",
		"hoverReachAbove",
		"overlayCrowdLimit",
	])
	.then((items) => {
		if (OVERLAY_POSITIONS.includes(items.overlayPosition)) {
			OVERLAY_POSITION = items.overlayPosition;
		}
		if (
			Number.isFinite(items.overlaySize) &&
			items.overlaySize >= 50 &&
			items.overlaySize <= 200
		) {
			OVERLAY_SCALE = items.overlaySize / 100;
		}
		if (items.authorNameMode === "display" || items.authorNameMode === "both") {
			AUTHOR_NAME_MODE = items.authorNameMode;
		}
		OVERLAY_WIDTH_FIT = items.overlayWidthMode === "fit";
		OVERLAY_SLIDE_HORIZONTAL = items.overlayAnimationAxis === "horizontal";
		if (
			items.previewPlacement === "right" ||
			items.previewPlacement === "left"
		) {
			PREVIEW_PLACEMENT = items.previewPlacement;
		}
		PREVIEW_FALLBACK =
			items.previewFallback === "opposite" ? "opposite" : "above";
		VERIFIED_BADGE_STYLE =
			items.verifiedBadgeStyle === "new" ? "new" : "classic";
		if (
			Number.isInteger(items.previewWidth) &&
			items.previewWidth >= 150 &&
			items.previewWidth <= 800
		) {
			PREVIEW_WIDTH = items.previewWidth;
		}
		if (
			Number.isInteger(items.previewMaxHeight) &&
			items.previewMaxHeight >= 100 &&
			items.previewMaxHeight <= 500
		) {
			PREVIEW_MAX_HEIGHT = items.previewMaxHeight;
		}
		if (
			Number.isInteger(items.hoverRadius) &&
			items.hoverRadius >= 2 &&
			items.hoverRadius <= 30
		) {
			HOVER_RADIUS = items.hoverRadius;
		}
		if (
			Number.isInteger(items.hoverReachAbove) &&
			items.hoverReachAbove >= 0 &&
			items.hoverReachAbove <= 80
		) {
			HOVER_REACH_ABOVE = items.hoverReachAbove;
		}
		SHOW_LIKES = items.showLikes === true;
		SHOW_REPLIES = items.showReplies === true;
		SHOW_PUBLISHED = items.showPublished === true;
		SHOW_BADGES = items.showBadges === true;
		if (
			Number.isFinite(items.fullscreenOverlaySize) &&
			items.fullscreenOverlaySize >= 50 &&
			items.fullscreenOverlaySize <= 400
		) {
			FULLSCREEN_SCALE = items.fullscreenOverlaySize / 100;
		}
		if (
			Number.isInteger(items.hideStampsMinTimestamps) &&
			items.hideStampsMinTimestamps >= 2
		) {
			HIDE_DOTS_MIN_TIMESTAMPS = items.hideStampsMinTimestamps;
		}
		if (
			Number.isInteger(items.hideOverlaysMinTimestamps) &&
			items.hideOverlaysMinTimestamps >= 2
		) {
			HIDE_OVERLAYS_MIN_TIMESTAMPS = items.hideOverlaysMinTimestamps;
		}
		if (
			items.hasOwnProperty("maxConcurrentOverlays") &&
			typeof items.maxConcurrentOverlays === "number"
		) {
			MAX_CONCURRENT_OVERLAYS = items.maxConcurrentOverlays;
		}
		if (
			Number.isInteger(items.overlayCrowdLimit) &&
			items.overlayCrowdLimit >= 2 &&
			items.overlayCrowdLimit <= 1000
		) {
			OVERLAY_CROWD_LIMIT = items.overlayCrowdLimit;
		}
		if (
			items.hasOwnProperty("overlayDuration") &&
			typeof items.overlayDuration === "number"
		) {
			OVERLAY_DURATION = items.overlayDuration;
		}
		if (
			items.hasOwnProperty("overlayOpacity") &&
			typeof items.overlayOpacity === "number"
		) {
			OVERLAY_OPACITY = items.overlayOpacity;
		}

		const existing = document.querySelectorAll(".yts-live-overlay");
		existing.forEach((el) => {
			el.style.setProperty("--yt-user-opacity", String(OVERLAY_OPACITY));
		});
	})
	.catch((err) => {});

// ---- Page lifecycle ----
// Deciding which video the add-on is showing, starting and stopping it, and keeping the dots attached to the player.

/**
 * Decides what the add-on should be doing right now and fixes any difference. Safe to call at any time, any number of
 * times: on navigation events, on a timer, on script load.
 */
async function sync() {
	const watchId = getVideoId();

	if (!watchId) {
		// Not a watch page: the player may be in the miniplayer, so keep what is loaded but hide anything on screen.
		if (overlayContainer || hoveredEntry) {
			log("left watch page, pausing overlays and preview");
			removeOverlayContainer();
			hidePreview();
		}
		if (!awayFromWatch) log("not on a watch page (miniplayer?), hiding dots");
		awayFromWatch = true;
		setDotsHidden(true); // no dots in the miniplayer; they stay attached and come back with the player
		return;
	}

	setDotsHidden(false);

	if (awayFromWatch) {
		awayFromWatch = false;
		if (watchId === activeVideoId && commentsReady) {
			// Don't trust anything left over from before: geometry, hooks and the video itself
			// may all have changed while the player was parked elsewhere.
			log("back on the watch page, rebuilding the dots from scratch");
			rebuildDots();
			return;
		}
	}

	if (watchId !== activeVideoId) {
		if (retryVideoId === watchId && Date.now() < retryAt) return;
		await activate(watchId);
		return;
	}

	ensureAttached();
}

/**
 * Starts showing comments for a video: stops whatever was running, loads the comments (waiting for the player and the
 * settings too), then builds the dots. It does nothing if the page moved on in the meantime, and after a failed load
 * sync() tries again after 8 seconds.
 */
async function activate(videoId) {
	deactivate();
	const token = loadToken;
	activeVideoId = videoId;
	log("activating", videoId);

	const [comments] = await Promise.all([
		loadComments(videoId),
		waitForSelector("#movie_player video", 2000).catch(() => null),
		optionsReady,
	]);

	if (token !== loadToken) return; // superseded while loading

	if (comments === null) {
		log("loading comments failed, will retry");
		activeVideoId = null;
		retryVideoId = videoId;
		retryAt = Date.now() + 8000; // wait 8 s before asking again
		return;
	}

	if (getVideoId() !== videoId) return; // URL moved on; the next sync() sorts it out

	timeComments = filterByTimestampCount(comments, HIDE_OVERLAYS_MIN_TIMESTAMPS);
	dotComments = filterByTimestampCount(comments, HIDE_DOTS_MIN_TIMESTAMPS);
	commentsReady = true;
	log(
		"ready",
		videoId,
		comments.length,
		"timestamps;",
		dotComments.length,
		"left for the bar and",
		timeComments.length,
		'for overlays after the "N+ timestamps" filters (bar filter:',
		HIDE_DOTS_MIN_TIMESTAMPS ?? "off",
		", overlay filter:",
		HIDE_OVERLAYS_MIN_TIMESTAMPS ?? "off",
		")",
	);
	addTimeComments(dotComments, token);
}

/**
 * Stops everything for the current video: cancels pending work, tells the background it can stop scanning, and
 * removes the dots, overlays and preview.
 */
function deactivate() {
	loadToken++;
	if (activeVideoId) releaseComments(activeVideoId);
	stopKeepAlive();
	activeVideoId = null;
	commentsReady = false;
	builtDuration = 0;
	timeComments = [];
	dotComments = [];
	removeDots();
	removeOverlayContainer();
	hidePreview();
}

/**
 * Makes sure the UI is attached to the current player and sized correctly. Cheap when everything is fine, so it runs
 * on a timer, on resize and fullscreen changes, and whenever our layer gets removed.
 */
function ensureAttached() {
	if (!commentsReady || !getVideoId()) return;
	const player = getPlayer();
	if (!player) return;

	hookPlayer(player);
	observePlayer(player);

	if (overlayContainer && !player.contains(overlayContainer)) {
		log("overlay container no longer in the player, dropping it");
		removeOverlayContainer();
	}
	applyOverlayScale();

	const video = getVideo();
	const duration = video?.duration;
	if (!(Number.isFinite(duration) && duration > 0)) return;

	// YouTube reuses one <video> for every video, so it can still report the previous video's
	// length when dots get built. Dots positioned with the wrong length are in the wrong place.
	if (builtDuration && Math.abs(duration - builtDuration) > 0.5) {
		log(
			"video duration changed",
			Math.round(builtDuration),
			"->",
			Math.round(duration),
			", rebuilding dots",
		);
		rebuildDots();
		return;
	}

	const layers = document.querySelectorAll(".yts-dots");
	if (
		layers.length !== 1 ||
		layers[0].parentElement !== getDotsMountPoint(player)
	) {
		log("dots layer missing or misplaced, rebuilding");
		removeDots();
		addTimeComments(dotComments);
		return;
	}
	layoutDots(layers[0]);
}

/** Hides or shows the dots without removing them, so they come back with the player. */
function setDotsHidden(hidden) {
	const display = hidden ? "none" : "";
	document.querySelectorAll(".yts-dots").forEach((dots) => {
		if (dots.style.display !== display) dots.style.display = display;
	});
}

/**
 * Removes and rebuilds the dots, then checks again shortly after, because the player may still be settling into its
 * new size.
 */
function rebuildDots() {
	removeDots();
	addTimeComments(dotComments);
	// the player may still be settling into its new size: re-check shortly after
	for (const delay of [150, 400, 900]) setTimeout(scheduleReattach, delay);
}

/**
 * Updates the dots in place for a fuller list: existing dots stay, new times are added and an open preview stays open
 * (a rebuild would close it). Anything unusual falls back to a full rebuild.
 */
function updateDots(comments) {
	const dots = document.querySelector(".yts-dots");
	const duration = getVideo()?.duration;
	if (
		!dots ||
		!(Number.isFinite(duration) && duration > 0) ||
		(builtDuration && Math.abs(duration - builtDuration) > 0.5)
	) {
		rebuildDots();
		return;
	}

	const groups = new Map();
	for (const tc of comments) {
		if (typeof tc.time !== "number" || tc.time > duration) continue;
		if (!groups.has(tc.time)) groups.set(tc.time, []);
		groups.get(tc.time).push(tc);
	}

	const existing = new Map(dotEntries.map((entry) => [entry.time, entry]));
	for (const [time, entry] of existing) {
		if (groups.has(time)) continue;
		if (entry === hoveredEntry) hidePreview();
		entry.el.remove();
		dotEntries.splice(dotEntries.indexOf(entry), 1);
		existing.delete(time);
	}

	for (const [time, commentsAtTime] of groups) {
		const entry = existing.get(time);
		if (!entry) {
			dots.appendChild(createTimestampDot(time, duration, commentsAtTime));
			continue;
		}
		const changed = commentsAtTime.length !== entry.commentsAtTime.length;
		entry.commentsAtTime = commentsAtTime;
		entry.index = Math.min(entry.index, commentsAtTime.length - 1);
		entry.el.classList.toggle("yts-dot-multiple", commentsAtTime.length > 1);
		if (changed && entry === hoveredEntry) {
			const nav = document.querySelector(".yts-preview-nav");
			if (nav) {
				nav.textContent = `${entry.index + 1} of ${commentsAtTime.length} comments`;
				nav.style.display = commentsAtTime.length > 1 ? "block" : "none";
			}
		}
	}
	layoutDots(dots);
}

/** Calls ensureAttached() on the next animation frame, at most once per frame. */
function scheduleReattach() {
	if (reattachQueued) return;
	reattachQueued = true;
	requestAnimationFrame(() => {
		reattachQueued = false;
		ensureAttached();
	});
}

/**
 * YouTube tears down and rebuilds parts of the player. If that takes our layer with it, this puts it back right away
 * instead of waiting for the next timer tick.
 */
function observePlayer(player) {
	if (observedPlayer === player && playerObserver) return;
	playerObserver?.disconnect();
	observedPlayer = player;
	playerObserver = new MutationObserver(() => {
		if (commentsReady && !document.querySelector(".yts-dots"))
			scheduleReattach();
	});
	playerObserver.observe(player, { childList: true, subtree: true });
}

// ---- Loading comments from the background script ----
// Asking the background for a video's comments, keeping a long scan alive, and swapping in fuller lists as they
// arrive.

/**
 * The video's timestamp comments: a finished answer kept in this page for 10 minutes, otherwise whatever the
 * background returns (starting the keep-alive pings when its scan is still running). null when loading failed.
 */
async function loadComments(videoId) {
	const cached = commentCache.get(videoId);
	// An unfinished scan is never served from here: asking the background again attaches to the
	// scan that is still running (or to its finished result) and costs no new requests.
	if (
		cached &&
		cached.complete &&
		Date.now() - cached.at < 10 * 60 * 1000 // reuse for 10 minutes
	) {
		log("comments from cache", videoId);
		return cached.comments;
	}

	const result = await fetchTimeComments(videoId);
	if (!result) return null;

	cacheComments(videoId, result.comments, result.done);
	if (!result.done) startKeepAlive(videoId);
	return result.comments;
}

// While the background still scans, ping it every 20 s so Firefox does not suspend it. Its answer says if the scan
// was lost or finished unseen, and then we ask again.
const KEEP_ALIVE_MS = 20000;
let keepAliveTimer = null;

/** Starts pinging the background every KEEP_ALIVE_MS while it still scans this video. */
function startKeepAlive(videoId) {
	stopKeepAlive();
	keepAliveTimer = setInterval(() => pingBackground(videoId), KEEP_ALIVE_MS);
}

/** Stops the pings. */
function stopKeepAlive() {
	if (keepAliveTimer !== null) clearInterval(keepAliveTimer);
	keepAliveTimer = null;
}

/**
 * One ping. If the background says the scan was lost, or finished without us seeing the result, asks for the comments
 * again.
 */
async function pingBackground(videoId) {
	if (videoId !== activeVideoId) return stopKeepAlive();
	let reply = null;
	try {
		reply = await browser.runtime.sendMessage({ type: "keepAlive", videoId });
	} catch (err) {
		return; // background unreachable right now: try again next time
	}
	if (videoId !== activeVideoId) return;
	if (reply && reply.alive && !reply.done) return; // still scanning, updates will come
	const result = await fetchTimeComments(videoId);
	if (result && videoId === activeVideoId)
		applyCommentsUpdate(videoId, result.comments, result.done);
}

/** Keeps a video's comments in this page for a while, at most 5 videos, with whether the scan was complete. */
function cacheComments(videoId, comments, complete) {
	commentCache.set(videoId, { comments, at: Date.now(), complete });
	while (commentCache.size > 5) {
		// keep at most 5 videos
		commentCache.delete(commentCache.keys().next().value);
	}
}

// A long scan keeps going in the background after the first answer and sends fuller lists as it finds more.
// They are swapped in by applyCommentsUpdate; the overlays read `timeComments` live.
browser.runtime.onMessage.addListener((message) => {
	if (message?.type === "timeCommentsUpdate")
		applyCommentsUpdate(
			message.videoId,
			message.comments,
			message.done === true,
		);
});

/**
 * Takes a fuller comment list for a video (pushed by the background, or fetched again after a ping): remembers it
 * and, if it is the video on screen, swaps it in and updates the dots when something was added.
 */
function applyCommentsUpdate(videoId, comments, done) {
	if (typeof videoId !== "string" || !Array.isArray(comments)) return;
	cacheComments(videoId, comments, done);
	if (done && videoId === activeVideoId) stopKeepAlive();
	if (videoId !== activeVideoId || !commentsReady || getVideoId() !== videoId)
		return;

	const before = dotComments.length;
	timeComments = filterByTimestampCount(comments, HIDE_OVERLAYS_MIN_TIMESTAMPS);
	dotComments = filterByTimestampCount(comments, HIDE_DOTS_MIN_TIMESTAMPS);
	log(
		"update",
		videoId,
		comments.length,
		"timestamps so far",
		done ? "(complete)" : "",
	);
	// Lists only grow while a scan runs, so an equal length means nothing changed on screen
	if (dotComments.length !== before) updateDots(dotComments);
}

/** Tells the background this tab no longer needs the video, so it can stop a scan nobody is waiting for. */
function releaseComments(videoId) {
	try {
		browser.runtime
			.sendMessage({ type: "releaseTimeComments", videoId })
			?.catch?.(() => {});
	} catch (err) {
		// background not reachable: nothing to release
	}
}

/**
 * Drops all timestamps of comments that have `minTimestamps` or more (chapter lists and the like). The background
 * emits one entry per timestamp, so the entries per commentId are the timestamps in that comment.
 */
function filterByTimestampCount(comments, minTimestamps) {
	if (!Array.isArray(comments)) return [];
	if (minTimestamps == null) return comments;

	const counts = new Map();
	for (const tc of comments) {
		counts.set(tc.commentId, (counts.get(tc.commentId) || 0) + 1);
	}
	return comments.filter((tc) => counts.get(tc.commentId) < minTimestamps);
}

// ---- Page helpers ----
// Finding the video, the player and the video's id, and the request for comments.

/** The id of the video on the watch page, or null on any other page (for example when playing in the miniplayer). */
function getVideoId() {
	if (window.location.pathname === "/watch") {
		return parseParams(window.location.href)["v"];
	}
	return null;
}

/**
 * The watch-page player. YouTube moves one player between the watch page and the miniplayer, so this prefers the one
 * inside the watch page and falls back to any #movie_player.
 */
function getPlayer() {
	return (
		document.querySelector(
			"ytd-watch-flexy #movie_player, ytd-watch-grid #movie_player",
		) || document.querySelector("#movie_player")
	);
}

/** The player's <video> element, or null. */
function getVideo() {
	return getPlayer()?.querySelector("video") || null;
}

/**
 * Asks the background for a video's comments. Resolves to { comments, done } (done is false while the background is
 * still scanning), or null if it failed or did not answer within a minute.
 */
function fetchTimeComments(videoId) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(null), 60000);
		try {
			browser.runtime.sendMessage(
				{ type: "fetchTimeComments", videoId },
				(response) => {
					clearTimeout(timer);
					if (response && Array.isArray(response.comments)) {
						resolve({
							comments: response.comments,
							done: response.done !== false,
						});
					} else {
						resolve(null);
					}
				},
			);
		} catch (err) {
			clearTimeout(timer);
			resolve(null);
		}
	});
}

// ---- Live overlays (shown when playback reaches a comment) ----
// Showing a comment as a popup when playback reaches its time: the size, the slide-in and the smooth re-layout.

/**
 * Playback moved: the comments whose timestamp is within half a second of the current time get overlays (see
 * showOverlaysFor). Each comment is dealt with once per visit to its moment, because the half-second window spans
 * several updates. Ignored while paused, and when the time moved by less than 0.1 s.
 */
function handleTimeUpdate(event) {
	if (!getVideoId()) return; // e.g. playing in the miniplayer: no popups
	const video = event.target;
	const currentTime = video.currentTime;

	if (video.paused || Math.abs(currentTime - lastVideoTime) < 0.1) {
		lastVideoTime = currentTime;
		return;
	}

	// Forget comments whose moment is now more than 2 s away; seeking back to them then shows them again
	for (const [key, time] of handledMoments) {
		if (Math.abs(time - currentTime) > 2) handledMoments.delete(key);
	}

	const nearby = timeComments.filter((tc) => {
		const timeDiff = Math.abs(tc.time - currentTime);
		// within half a second of the comment's time
		return timeDiff <= 0.5 && !handledMoments.has(momentKey(tc));
	});
	// Marked even when already on screen, so a comment pushed off later is not brought back by the next update
	for (const tc of nearby) handledMoments.set(momentKey(tc), tc.time);

	showOverlaysFor(nearby.filter((tc) => !isCommentCurrentlyShown(tc)));
	lastVideoTime = currentTime;
}

/** Identifies one timestamp of one comment. */
function momentKey(comment) {
	return comment.commentId + ":" + comment.timestamp;
}

/**
 * Shows overlays for the comments that just reached their time. A popular moment can have hundreds of comments, far
 * more than fit on screen: only the most liked ones are shown (the rest would push each other off at once, and every
 * overlay is real work to build). With OVERLAY_CROWD_LIMIT set, a moment with more comments than that shows none.
 */
function showOverlaysFor(comments) {
	if (OVERLAY_CROWD_LIMIT !== null && comments.length > OVERLAY_CROWD_LIMIT) {
		return;
	}
	const chosen =
		comments.length > MAX_CONCURRENT_OVERLAYS
			? [...comments]
					.sort((a, b) => likeCount(b) - likeCount(a))
					.slice(0, MAX_CONCURRENT_OVERLAYS)
			: comments;
	chosen.forEach(showLiveOverlay);
}

/**
 * A comment's likes as a number, from the short text shown for it ("961", "1,234", "1.2K", "3M"); 0 when there is
 * none or it cannot be read (some languages write it differently), which keeps those comments in their original order.
 */
function likeCount(comment) {
	const match = /^([\d.,]+)\s*([KMB])?$/i.exec(
		String(comment.likes ?? "").trim(),
	);
	if (!match) return 0;
	const units = { K: 1e3, M: 1e6, B: 1e9 };
	return (
		parseFloat(match[1].replace(/,/g, "")) *
		(units[match[2]?.toUpperCase()] ?? 1)
	);
}

/** Whether an overlay for this timestamp of this comment is already on screen. */
function isCommentCurrentlyShown(comment) {
	return activeOverlays.some(
		(overlay) =>
			overlay.commentId === comment.commentId &&
			overlay.timestamp === comment.timestamp,
	);
}

/**
 * Shows one overlay: removes the oldest first when too many are up, slides the new one in, and removes it again after
 * OVERLAY_DURATION.
 */
function showLiveOverlay(timeComment) {
	if (activeOverlays.length >= MAX_CONCURRENT_OVERLAYS) {
		const oldestOverlay = activeOverlays.shift();
		removeOverlay(oldestOverlay);
	}

	const container = getOrCreateOverlayContainer();
	const overlay = createOverlayElement(timeComment);

	// The overlay itself is zoomed (for the size setting). Its wrapper is not, so everything that
	// measures or animates positions can work in plain pixels.
	const slot = document.createElement("div");
	slot.className = "yts-overlay-slot";
	slot.appendChild(overlay);

	const overlayData = {
		element: overlay,
		slot,
		commentId: timeComment.commentId,
		timestamp: timeComment.timestamp,
		startTime: Date.now(),
	};
	// For stacks anchored to the bottom a new overlay pushes the older ones up
	animateReflow(() => {
		container.appendChild(slot);
		activeOverlays.push(overlayData);
	});

	requestAnimationFrame(() => {
		overlay.style.opacity = String(OVERLAY_OPACITY);
		overlay.style.transform = "translateX(0)";
	});

	setTimeout(() => {
		removeOverlay(overlayData);
	}, OVERLAY_DURATION);
}

/** Whether the player is in full screen. */
function isPlayerFullscreen(player = getPlayer()) {
	return (
		!!document.fullscreenElement ||
		!!player?.classList.contains("ytp-fullscreen")
	);
}

/**
 * Size of the overlays right now: the normal size, or in full screen either the explicit full screen size or the
 * normal size scaled up with the player.
 */
function currentOverlayScale() {
	const player = getPlayer();
	if (!isPlayerFullscreen(player)) return OVERLAY_SCALE;
	if (FULLSCREEN_SCALE !== null) return FULLSCREEN_SCALE;

	const height = player?.getBoundingClientRect().height || 0;
	const auto = Math.min(
		Math.max(height / FULLSCREEN_AUTO_REFERENCE_HEIGHT, 1),
		FULLSCREEN_AUTO_MAX,
	);
	return OVERLAY_SCALE * auto;
}

/**
 * How far (px) bottom-anchored overlays must stay above the bottom edge to clear the controls, which are taller in
 * full screen.
 */
function currentOverlayBottomOffset() {
	const player = getPlayer();
	const controls = player?.querySelector(".ytp-chrome-bottom");
	if (!player || !controls) return OVERLAY_BOTTOM_OFFSET_MIN;
	const controlsRect = controls.getBoundingClientRect();
	if (!(controlsRect.height > 0)) return OVERLAY_BOTTOM_OFFSET_MIN;
	const needed = Math.round(
		player.getBoundingClientRect().bottom - controlsRect.top + 12,
	);
	return Math.min(Math.max(needed, OVERLAY_BOTTOM_OFFSET_MIN), 200);
}

/** Passes the current size and bottom offset to the CSS as variables, touching the page only when a value changed. */
function setOverlayVars(container) {
	const scale = String(Math.round(currentOverlayScale() * 1000) / 1000);
	const bottom = currentOverlayBottomOffset() + "px";
	if (container.style.getPropertyValue("--yt-overlay-scale") !== scale) {
		container.style.setProperty("--yt-overlay-scale", scale);
	}
	if (container.style.getPropertyValue("--yt-overlay-bottom") !== bottom) {
		container.style.setProperty("--yt-overlay-bottom", bottom);
	}
}

/** Re-applied on resize and fullscreen changes, so overlays that are already showing resize live. */
function applyOverlayScale() {
	if (overlayContainer?.isConnected) setOverlayVars(overlayContainer);
}

/**
 * Overlays slide from, and back to, the screen edge their stack is anchored to. up/down: top stacks enter moving down
 * and leave moving up, bottom stacks the reverse; left/right likewise (centred stacks always slide up/down). Each
 * value is where the overlay starts (entering) or ends up (leaving), relative to its resting place.
 */
function overlayMotion() {
	if (OVERLAY_SLIDE_HORIZONTAL && !OVERLAY_POSITION.endsWith("center")) {
		const side = OVERLAY_POSITION.endsWith("right") ? 1 : -1;
		return {
			enter: `translateX(${side * 24}px)`,
			exit: `translateX(${side * 14}px)`,
		};
	}
	const side = OVERLAY_POSITION.startsWith("bottom") ? 1 : -1;
	return {
		enter: `translateY(${side * 20}px)`,
		exit: `translateY(${side * 12}px)`,
	};
}

/**
 * Smooth re-layout (FLIP): measures the overlays before and after `change` adds or removes some, then animates
 * whatever moved.
 */
function animateReflow(change) {
	const canAnimate =
		typeof Element.prototype.animate === "function" &&
		!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

	const before = new Map();
	if (canAnimate) {
		for (const data of activeOverlays) {
			const slot = data.slot;
			if (slot?.isConnected) before.set(slot, slot.getBoundingClientRect().top);
		}
	}

	change();
	if (!canAnimate) return;

	for (const [slot, oldTop] of before) {
		if (!slot.isConnected || slot.dataset.leaving) continue;
		const dy = oldTop - slot.getBoundingClientRect().top;
		if (Math.abs(dy) < 0.5) continue;
		// 'add' stacks on top of a move that is still running instead of replacing it
		slot.animate(
			[{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
			{
				duration: OVERLAY_REFLOW_MS,
				easing: OVERLAY_REFLOW_EASING,
				composite: "add",
			},
		);
	}
}

/**
 * Takes a slot out of the layout without moving it, so the others close the gap while it fades. It is pinned to the
 * stack's anchored side, because the container shrinks and would otherwise carry it along.
 */
function pinInPlace(slot) {
	const container = slot.parentElement;
	if (!container) return;
	const rect = slot.getBoundingClientRect();
	const box = container.getBoundingClientRect();
	const position = container.dataset.position || "top-left";

	slot.dataset.leaving = "1";
	slot.style.position = "absolute";
	// Above the others: while they glide into the gap they would otherwise be painted over the
	// leaving overlay and hide its exit animation (which is what you see in a top-anchored stack)
	slot.style.zIndex = "1";
	slot.style.margin = "0";
	slot.style.width = rect.width + "px";

	if (position.startsWith("bottom"))
		slot.style.bottom = box.bottom - rect.bottom + "px";
	else slot.style.top = rect.top - box.top + "px";

	if (position.endsWith("right")) {
		slot.style.right = box.right - rect.right + "px";
	} else if (position.endsWith("center")) {
		// the container stays centred however wide it is, so measure from its centre
		slot.style.left = `calc(50% + ${rect.left - (box.left + box.width / 2)}px)`;
	} else {
		slot.style.left = rect.left - box.left + "px";
	}
}

/** Fades an overlay out and removes it while the others close the gap. Calling it twice is harmless. */
function removeOverlay(overlayData) {
	if (!overlayData || !overlayData.element || overlayData.leaving) return;
	overlayData.leaving = true;
	const overlay = overlayData.element;
	const slot = overlayData.slot || overlay;

	const idx = activeOverlays.indexOf(overlayData);
	if (idx > -1) activeOverlays.splice(idx, 1);

	// the others close the gap (animated) while this one fades out where it was
	animateReflow(() => pinInPlace(slot));

	overlay.style.opacity = "0";
	overlay.style.transform = overlayMotion().exit;

	setTimeout(() => {
		if (slot.parentNode) slot.parentNode.removeChild(slot);
	}, 500); // after the CSS fade-out (0.32 s) is done
}

// ---- Comment text: timestamps, formatting and emoji ----
// Finding timestamps in a comment and turning its text, formatting and emoji into DOM nodes.

// What counts as a timestamp; the rules are described in background/timestamps.js.
// Keep in sync: the same two regular expressions are in that file (TIMESTAMP_SOURCE and URL_SOURCE); change both.
const TIMESTAMP_SOURCE =
	"(?<!\\d)(?<!\\d:)(?:\\d{1,2}:[0-5]\\d:[0-5]\\d|\\d{1,2}:[0-5]\\d)(?![\\d%])(?!:\\d)";
const TIMESTAMP_URL_SOURCE = "\\b(?:https?:\\/\\/|www\\.)\\S+";

/**
 * Where each timestamp sits in a comment, as [{ from, to }] in order. Matches inside a link are skipped. Keep in
 * sync: findTimestamps in background/timestamps.js does the same.
 */
function findTimestampSpans(text) {
	const urls = [];
	const urlPattern = new RegExp(TIMESTAMP_URL_SOURCE, "gi");
	let match;
	while ((match = urlPattern.exec(text)) !== null) {
		urls.push([match.index, match.index + match[0].length]);
	}

	const spans = [];
	const pattern = new RegExp(TIMESTAMP_SOURCE, "g");
	while ((match = pattern.exec(text)) !== null) {
		const from = match.index;
		const to = from + match[0].length;
		if (urls.some(([a, b]) => from < b && to > a)) continue;
		spans.push({ from, to });
	}
	return spans;
}

/**
 * YouTube emoji (custom and Unicode) are images. The placeholder text (such as :name: or the character itself) stays
 * as alt text and as the fallback if the image fails to load. Only https images are used.
 */
function createEmojiNode(emoji, fallbackText) {
	if (typeof emoji.url !== "string" || !emoji.url.startsWith("https://")) {
		return document.createTextNode(fallbackText);
	}
	const img = document.createElement("img");
	img.className = "yts-emoji";
	img.alt = fallbackText;
	img.draggable = false;
	img.addEventListener("error", () =>
		img.replaceWith(document.createTextNode(fallbackText)),
	);
	img.src = emoji.url;
	return img;
}

/**
 * The nodes for text.slice(from, to), split wherever the formatting changes, with bold, italic and strikethrough
 * wrapped around them and emoji as images.
 */
function createStyledNodes(text, styles, from, to, emojis = []) {
	const cuts = new Set([from, to]);
	for (const st of styles) {
		if (st.start > from && st.start < to) cuts.add(st.start);
		if (st.end > from && st.end < to) cuts.add(st.end);
	}
	for (const em of emojis) {
		if (em.start > from && em.start < to) cuts.add(em.start);
		if (em.end > from && em.end < to) cuts.add(em.end);
	}
	const points = [...cuts].sort((a, b) => a - b);

	const nodes = [];
	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i];
		const b = points[i + 1];
		const covering = styles.filter((st) => st.start <= a && st.end >= b);
		const emoji = emojis.find((em) => em.start === a && em.end === b);
		let node = emoji
			? createEmojiNode(emoji, text.slice(a, b))
			: document.createTextNode(text.slice(a, b));
		const wrap = (cls) => {
			const span = document.createElement("span");
			span.className = cls;
			span.appendChild(node);
			node = span;
		};
		if (covering.some((st) => st.strikethrough)) wrap("yts-fmt-strike");
		if (covering.some((st) => st.italic)) wrap("yts-fmt-italic");
		if (covering.some((st) => st.bold)) wrap("yts-fmt-bold");
		nodes.push(node);
	}
	return nodes;
}

/**
 * Builds the comment text as a styled fragment. Each timestamp goes to createStamp(ts); if that returns an element,
 * the timestamp text is put inside it, otherwise it stays plain text.
 */
function createStyledFragment(text, styles, createStamp, emojis) {
	const frag = document.createDocumentFragment();
	if (!text) return frag;
	styles = Array.isArray(styles) ? styles : [];
	emojis = Array.isArray(emojis) ? emojis : [];

	let lastIndex = 0;
	for (const { from, to } of findTimestampSpans(text)) {
		for (const node of createStyledNodes(text, styles, lastIndex, from, emojis))
			frag.appendChild(node);

		const stamp = createStamp ? createStamp(text.slice(from, to)) : null;
		const nodes = createStyledNodes(text, styles, from, to, emojis);
		if (stamp) {
			for (const node of nodes) stamp.appendChild(node);
			frag.appendChild(stamp);
		} else {
			for (const node of nodes) frag.appendChild(node);
		}
		lastIndex = to;
	}
	for (const node of createStyledNodes(
		text,
		styles,
		lastIndex,
		text.length,
		emojis,
	))
		frag.appendChild(node);
	return frag;
}

/** Makes a timestamp written in a comment seek the video when clicked (or activated with the keyboard). */
function makeTimestampSeekable(span, ts) {
	span.setAttribute("role", "button");
	span.tabIndex = 0;
	span.addEventListener("click", (ev) => {
		ev.stopPropagation();
		const secs = parseTimestampToSeconds(ts);
		const video = getVideo && getVideo();
		if (video && secs != null) {
			video.currentTime = Math.max(
				0,
				Math.min(video.duration || Infinity, secs),
			);
			video.play().catch(() => {});
		}
	});
	span.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" || ev.key === " ") {
			ev.preventDefault();
			span.click();
		}
	});
}

/**
 * The overlay's comment text. The timestamp this overlay is showing gets the full highlight (accent text, background
 * and border). Any other timestamp in the same comment gets the accent text colour only. Both seek.
 */
function formatCommentTextWithTimestampSpans(
	text,
	activeTimestamp,
	styles,
	emojis,
) {
	return createStyledFragment(
		text,
		styles,
		(ts) => {
			const isActive = !!activeTimestamp && ts === activeTimestamp;
			if (!isActive && parseTimestampToSeconds(ts) == null) return null; // not a real timestamp (e.g. 1:99)

			const span = document.createElement("span");
			span.className = isActive
				? "yts-live-overlay-text-stamp"
				: "yts-live-overlay-text-link";
			makeTimestampSeekable(span, ts);
			return span;
		},
		emojis,
	);
}

/**
 * Seconds for a timestamp such as "1:23" or "1:02:03", or null if it is not usable. Unlike parseTimestamp in
 * background/timestamps.js it also accepts a bare number and uses only the last three parts.
 */
function parseTimestampToSeconds(ts) {
	if (!ts || typeof ts !== "string") return null;
	const parts = ts.split(":").map((p) => parseInt(p, 10));
	if (parts.some((p) => Number.isNaN(p))) return null;
	if (parts.length === 1) return parts[0];
	if (parts.length === 2) {
		const [m, s] = parts;
		if (s > 59) return null;
		return m * 60 + s;
	}
	const last3 = parts.slice(-3);
	const [h, m, s] = last3;
	if (s > 59 || m > 59) return null;
	return h * 3600 + m * 60 + s;
}

// ---- Author line and overlay elements ----
// Building the author name with badges, the stats line and the overlay itself.

// Tags and attribute names an icon in icons.js may use; anything else in that data is ignored.
const ICON_TAGS = [
	"path",
	"circle",
	"ellipse",
	"rect",
	"polygon",
	"polyline",
	"line",
	"g",
];

/**
 * Draws a badge icon from the bundled data in content/icons.js (made by build-icons.mjs from SVG files). The data is
 * plain shapes, so the icon is built with createElementNS and no markup is ever parsed. Returns null when there is no
 * icon of that name, and the caller falls back to the plain badge.
 */
function createBadgeIcon(name) {
	const icon = globalThis.YTS_ICONS?.[name];
	if (
		!icon ||
		typeof icon.viewBox !== "string" ||
		!Array.isArray(icon.shapes)
	) {
		return null;
	}
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", icon.viewBox);
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("focusable", "false");
	for (const shape of icon.shapes) {
		if (!ICON_TAGS.includes(shape?.tag)) continue;
		const node = document.createElementNS(ns, shape.tag);
		for (const [attr, value] of Object.entries(shape.attrs ?? {})) {
			if (/^(on|href|xlink)/i.test(attr)) continue;
			node.setAttribute(attr, String(value));
		}
		svg.appendChild(node);
	}
	return svg.firstChild ? svg : null;
}

/**
 * One badge next to the author's name: the icon when there is one (named `iconName`, which is `kind` unless given),
 * otherwise a disc with a text glyph.
 */
function createBadge(kind, title, glyph, iconName = kind) {
	const badge = document.createElement("span");
	badge.title = title;
	const icon = createBadgeIcon(iconName);
	if (icon) {
		badge.className = "yts-badge yts-badge-icon";
		badge.appendChild(icon);
	} else {
		badge.className = `yts-badge yts-badge-${kind}`;
		badge.dataset.glyph = glyph; // drawn by CSS so it can take the card's background colour
	}
	return badge;
}

/**
 * Fills `el` with the author's name (handle, display name or both, depending on the option), followed by badges if
 * enabled. With badges on, the channel owner's name sits in a grey pill, as it does on YouTube. `displayName` only
 * exists when the background looked it up.
 */
function fillAuthorName(el, timeComment) {
	el.textContent = "";
	const handle = timeComment.authorName || "";
	const display = timeComment.displayName || "";

	let main = handle || "Unknown";
	let secondary = "";
	if (AUTHOR_NAME_MODE !== "handle" && display) {
		main = display;
		if (AUTHOR_NAME_MODE === "both" && handle && handle !== display)
			secondary = handle;
	}

	// The channel owner's name is not a badge after the name: YouTube puts the name itself inside a pill
	let nameParent = el;
	if (SHOW_BADGES && timeComment.creator) {
		nameParent = document.createElement("span");
		nameParent.className = "yts-name-pill";
		nameParent.title = "Channel owner";
		el.appendChild(nameParent);
	}
	nameParent.appendChild(document.createTextNode(main));
	if (secondary) {
		const handleEl = document.createElement("span");
		handleEl.className = "yts-handle";
		handleEl.textContent = " " + secondary;
		nameParent.appendChild(handleEl);
	}

	if (SHOW_BADGES) {
		if (timeComment.verified) {
			const icon = VERIFIED_BADGE_STYLE === "new" ? "verified-new" : "verified";
			el.appendChild(createBadge("verified", "Verified", "✓", icon));
		}
		if (timeComment.artist) {
			el.appendChild(createBadge("artist", "Official Artist Channel", "♪"));
		}
		// Membership badge: the channel's own badge image
		if (
			typeof timeComment.memberBadgeUrl === "string" &&
			timeComment.memberBadgeUrl.startsWith("https://")
		) {
			const img = document.createElement("img");
			img.className = "yts-badge-member";
			img.alt = timeComment.memberBadgeLabel || "Member";
			img.title = timeComment.memberBadgeLabel || "Member";
			img.draggable = false;
			img.addEventListener("error", () => img.remove());
			img.src = timeComment.memberBadgeUrl;
			el.appendChild(img);
		}
	}
}

/** The stats line, like "188K likes • 961 replies • 10 months ago", limited to what is enabled and available. */
function buildMetaText(timeComment) {
	const parts = [];
	if (SHOW_LIKES && timeComment.likes) {
		parts.push(
			`${timeComment.likes} ${timeComment.likes === "1" ? "like" : "likes"}`,
		);
	}
	if (SHOW_REPLIES && timeComment.replies) {
		parts.push(
			`${timeComment.replies} ${timeComment.replies === "1" ? "reply" : "replies"}`,
		);
	}
	if (SHOW_PUBLISHED && timeComment.published)
		parts.push(timeComment.published);
	return parts.join(" • ");
}

/**
 * Builds one overlay: avatar, author line, optional stats and the scrollable comment text. The wheel scrolls the text
 * while it can scroll, and a middle click opens the comment on YouTube.
 */
function createOverlayElement(timeComment) {
	const overlay = document.createElement("div");
	overlay.className = "yts-live-overlay";

	const avatar = document.createElement("img");
	avatar.className = "yts-live-overlay-avatar";
	avatar.alt = timeComment.authorName || "User";
	avatar.src = timeComment.authorAvatar || "";

	const content = document.createElement("div");
	content.className = "yts-live-overlay-content";

	const authorName = document.createElement("div");
	authorName.className = "yts-live-overlay-author";
	fillAuthorName(authorName, timeComment);

	const metaText = buildMetaText(timeComment);
	let meta = null;
	if (metaText) {
		meta = document.createElement("div");
		meta.className = "yts-live-overlay-meta";
		meta.textContent = metaText;
	}

	const commentText = document.createElement("div");
	commentText.className = "yts-live-overlay-text";
	commentText.appendChild(
		formatCommentTextWithTimestampSpans(
			timeComment.text || "",
			timeComment.timestamp,
			timeComment.styles,
			timeComment.emojis,
		),
	);

	const scrollShadow = document.createElement("div");
	scrollShadow.className = "yts-live-overlay-text-scroll-shadow";
	scrollShadow.style.opacity = "0";

	const updateShadow = () => {
		const isScrollable =
			commentText.scrollHeight > commentText.clientHeight + 2;
		const atBottom =
			commentText.scrollTop + commentText.clientHeight >=
			commentText.scrollHeight - 2;
		scrollShadow.style.opacity = isScrollable && !atBottom ? "1" : "0";
	};

	commentText.addEventListener("scroll", updateShadow);
	requestAnimationFrame(() => requestAnimationFrame(updateShadow));

	content.appendChild(authorName);
	if (meta) content.appendChild(meta);
	content.appendChild(commentText);
	commentText.appendChild(scrollShadow);

	overlay.appendChild(avatar);
	overlay.appendChild(content);

	commentText.addEventListener(
		"wheel",
		(e) => {
			const atTop = commentText.scrollTop <= 0;
			const atBottom =
				commentText.scrollTop + commentText.clientHeight >=
				commentText.scrollHeight - 1;
			if (commentText.scrollHeight > commentText.clientHeight) {
				if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atBottom)) {
					e.stopPropagation();
					e.preventDefault();
					commentText.scrollBy({ top: e.deltaY, behavior: "auto" });
				}
			}
		},
		{ passive: false },
	);

	overlay.addEventListener("auxclick", (e) => {
		if (e.button === 1) {
			e.preventDefault();
			const videoId = activeVideoId || getVideoId();
			const commentId = timeComment.commentId;
			if (videoId && commentId) {
				window.open(
					`https://www.youtube.com/watch?v=${videoId}&lc=${commentId}`,
					"_blank",
				);
			}
		}
	});

	return overlay;
}

/**
 * The element that holds the overlay slots, created on first use. A leftover one that YouTube's player rebuild moved
 * out of the player is dropped first, because it would be invisible.
 */
function getOrCreateOverlayContainer() {
	const player = getPlayer();

	// YouTube can move or rebuild the player; a container left behind is invisible
	if (
		overlayContainer &&
		(!overlayContainer.isConnected ||
			(player && !player.contains(overlayContainer)))
	) {
		removeOverlayContainer();
	}

	if (!overlayContainer) {
		const container = document.createElement("div");
		container.classList.add("yts-overlay-container");
		container.dataset.position = OVERLAY_POSITION;
		container.dataset.width = OVERLAY_WIDTH_FIT ? "fit" : "uniform";
		setOverlayVars(container);
		container.style.setProperty("--yt-overlay-enter", overlayMotion().enter);

		if (!player) return container; // nowhere to attach yet: don't cache it
		player.appendChild(container);
		overlayContainer = container;
	}
	return overlayContainer;
}

/** Removes the overlay container and forgets every overlay. */
function removeOverlayContainer() {
	if (overlayContainer) {
		overlayContainer.remove();
		overlayContainer = null;
	}
	activeOverlays = [];
	handledMoments.clear();
}

/** Resolves with the first element matching the selector as soon as it exists, and rejects after timeoutMs. */
function waitForSelector(selector, timeoutMs = 5000) {
	return new Promise((resolve, reject) => {
		const el = document.querySelector(selector);
		if (el) return resolve(el);

		const observer = new MutationObserver(() => {
			const found = document.querySelector(selector);
			if (found) {
				observer.disconnect();
				resolve(found);
			}
		});
		observer.observe(document.documentElement, {
			childList: true,
			subtree: true,
		});

		setTimeout(() => {
			observer.disconnect();
			reject(new Error(`Timeout waiting for ${selector}`));
		}, timeoutMs);
	});
}

// ---- Dots on the progress bar and mouse handling ----
// Placing the dots, working out which dot the cursor is on, and handling hover, wheel and middle-click.

/**
 * Draws the dots for a list of comments: waits until the video and its length are known, groups the comments by time
 * and puts one dot per time on the bar. `token` is the load that asked for it; a stale one does nothing.
 */
function addTimeComments(comments, token = loadToken) {
	if (token !== loadToken) return; // belongs to a video we have already left

	const video = getVideo();
	if (!video) {
		waitForSelector("#movie_player video", 2000)
			.then(() => addTimeComments(comments, token))
			.catch(() => {});
		return;
	}

	const duration =
		typeof video.duration === "number" && isFinite(video.duration)
			? video.duration
			: NaN;
	if (!duration || Number.isNaN(duration) || duration <= 0) {
		// Wait for metadata, keeping at most one such listener around
		if (pendingMeta)
			pendingMeta.video.removeEventListener(
				"loadedmetadata",
				pendingMeta.handler,
			);
		const handler = () => {
			video.removeEventListener("loadedmetadata", handler);
			if (pendingMeta?.handler === handler) pendingMeta = null;
			addTimeComments(comments, token);
		};
		pendingMeta = { video, handler };
		video.addEventListener("loadedmetadata", handler);
		return;
	}

	const dots = getOrCreateDots();
	if (!dots) return;
	dots.replaceChildren(); // rebuilding must never stack a second set of dots
	dotEntries = [];
	hidePreview();

	const groupedComments = new Map();
	for (const tc of comments) {
		if (typeof tc.time !== "number" || tc.time > duration) continue;
		const timeKey = tc.time.toString();
		if (!groupedComments.has(timeKey)) groupedComments.set(timeKey, []);
		groupedComments.get(timeKey).push(tc);
	}

	for (const [timeKey, commentsAtTime] of groupedComments) {
		const time = parseFloat(timeKey);
		const dot = createTimestampDot(time, duration, commentsAtTime);
		dots.appendChild(dot);
	}

	layoutDots(dots);
	hookPlayer(getPlayer());
	observePlayer(getPlayer());

	builtDuration = duration;
	const beyond = comments.filter(
		(tc) => typeof tc.time === "number" && tc.time > duration,
	).length;
	if (beyond)
		log(beyond, "timestamps are later than the video length and were skipped");
	const r = dots.getBoundingClientRect();
	log(
		"built",
		dotEntries.length,
		"dots for a",
		Math.round(duration),
		"s video; layer at",
		[r.left, r.top, r.width, r.height].map(Math.round).join(","),
	);
}

/**
 * A dot is purely visual (pointer-events: none), so it can never get in the way of YouTube's own progress bar.
 * Hovering is worked out from the cursor position, see findEntryAt().
 */
function createTimestampDot(time, videoDuration, commentsAtTime) {
	const dot = document.createElement("div");
	dot.classList.add("yts-dot");

	if (commentsAtTime.length > 1) {
		dot.classList.add("yts-dot-multiple");
	}

	const fraction = time / videoDuration;
	dot.style.left = `${fraction * 100}%`; // the CSS centres the circle on this point

	dotEntries.push({ el: dot, fraction, time, commentsAtTime, index: 0 });
	return dot;
}

// How far below the thin bar (px) the cursor still counts as being on it. The sideways and above-the-bar reach are
// settings (HOVER_RADIUS, HOVER_REACH_ABOVE). Shared by findEntryAt and isCursorNearDots.
const HIT_BAND_BELOW_PX = 8;

/** The dot closest to the cursor, if the cursor is on (or just around) the progress bar. */
function findEntryAt(clientX, clientY) {
	const dots = document.querySelector(".yts-dots");
	if (!dots || dotEntries.length === 0) return null;

	const rect = dots.getBoundingClientRect();
	if (!(rect.width > 0)) return null;
	if (
		clientY < rect.top - HOVER_REACH_ABOVE ||
		clientY > rect.bottom + HIT_BAND_BELOW_PX
	)
		return null;

	let best = null;
	let bestDistance = HOVER_RADIUS;
	for (const entry of dotEntries) {
		const distance = Math.abs(
			clientX - (rect.left + entry.fraction * rect.width),
		);
		if (distance <= bestDistance) {
			best = entry;
			bestDistance = distance;
		}
	}
	return best;
}

/** Moves the hover to a dot, or to none: highlights it and shows its comment in the preview. */
function setHoveredEntry(entry) {
	if (entry === hoveredEntry) return;
	if (!entry) {
		hidePreview();
		return;
	}

	hoveredEntry?.el.classList.remove("yts-dot-hover");
	hoveredEntry = entry;
	hoveredDot = entry.el;
	entry.el.classList.add("yts-dot-hover");
	showPreview(
		entry.commentsAtTime[entry.index],
		entry.commentsAtTime.length,
		entry.index,
	);
}

/** Is the cursor on (or just around) the progress bar? Same zone as the hover detection in findEntryAt(). */
function isCursorNearDots(dots, clientX, clientY) {
	if (!dots) return false;
	const rect = dots.getBoundingClientRect();
	if (!(rect.width > 0)) return false;
	return (
		clientX >= rect.left - HOVER_RADIUS &&
		clientX <= rect.right + HOVER_RADIUS &&
		clientY >= rect.top - HOVER_REACH_ABOVE &&
		clientY <= rect.bottom + HIT_BAND_BELOW_PX
	);
}

/** While the cursor is on the bar every dot grows and turns pure white (the CSS does the rest). */
function setDotsNear(near) {
	document.querySelector(".yts-dots")?.classList.toggle("yts-dots-near", near);
}

/**
 * Mouse moved over the player: grows the dots when the cursor is on the bar and hovers the dot under it. The dots
 * never receive mouse events themselves.
 */
function onPlayerMouseMove(event) {
	if (!commentsReady || !getVideoId()) return;
	setDotsNear(
		isCursorNearDots(
			document.querySelector(".yts-dots"),
			event.clientX,
			event.clientY,
		),
	);
	const entry = findEntryAt(event.clientX, event.clientY);
	if (DEBUG && !entry) logHoverMiss(event);
	setHoveredEntry(entry);
}

/** Debug only: when the cursor is on the progress bar but no dot is hit, logs where everything is. */
function logHoverMiss(event) {
	const now = Date.now();
	if (now - lastHoverLog < 1500) return;
	const dots = document.querySelector(".yts-dots");
	const rect = dots?.getBoundingClientRect();
	if (!rect || Math.abs(event.clientY - (rect.top + rect.height / 2)) > 40)
		return;
	lastHoverLog = now;
	log(
		"cursor near the progress bar but not on a dot",
		JSON.stringify({
			cursor: [event.clientX, event.clientY],
			layer: [rect.left, rect.top, rect.width, rect.height].map(Math.round),
			display: dots.style.display || "shown",
			dotX: dotEntries.map((e) =>
				Math.round(rect.left + e.fraction * rect.width),
			),
		}),
	);
}

/** The cursor left the player: dots back to normal and the preview hidden. */
function onPlayerMouseLeave() {
	setDotsNear(false);
	setHoveredEntry(null);
}

/** A middle click on a hovered dot opens its comment on YouTube in a new tab. */
function onPlayerAuxClick(event) {
	if (event.button !== 1 || !hoveredEntry) return;
	event.preventDefault();
	event.stopPropagation();
	openCommentInNewTab(hoveredEntry.commentsAtTime[hoveredEntry.index]);
}

// Wheel movements over a hovered dot are added up and handled once per frame.
const throttledWheel = withWheelThrottle((deltaY) => {
	const entry = hoveredEntry;
	if (!entry) return;
	handleWheelNavigation(
		deltaY,
		entry.commentsAtTime,
		entry.index,
		(newIndex) => {
			entry.index = newIndex;
		},
	);
});

/** The wheel over a hovered dot scrolls or switches its comment instead of the page. */
function onPlayerWheel(event) {
	if (!hoveredEntry) return;
	throttledWheel(event);
}

/**
 * Adds our mouse listeners to a player, once per player. They sit on the player (in the capture phase) because the
 * dots themselves ignore the mouse.
 */
function hookPlayer(player) {
	if (!player || hookedPlayers.has(player)) return;
	hookedPlayers.add(player);
	player.addEventListener("mousemove", onPlayerMouseMove, true);
	player.addEventListener("mouseleave", onPlayerMouseLeave);
	player.addEventListener("wheel", onPlayerWheel, {
		capture: true,
		passive: false,
	});
	player.addEventListener("auxclick", onPlayerAuxClick, true);
	log("hooked player mouse handling");
}

/**
 * Wheel over a hovered dot: scrolls the preview's text while it can scroll, otherwise switches to the previous or
 * next comment at that time once the wheel has moved far enough. Shows the preview first if it was hidden.
 */
function handleWheelNavigation(
	deltaY,
	commentsAtTime,
	currentIndex,
	updateIndex,
) {
	const SWITCH_THRESHOLD = 100; // wheel distance needed to switch to the next comment
	const preview = getOrCreatePreview();
	const textElement = preview.querySelector(".yts-preview-text");

	if (!preview || preview.style.display === "none") {
		showPreview(
			commentsAtTime[currentIndex],
			commentsAtTime.length,
			currentIndex,
		);
		return;
	}

	const switchTo = (newIndex) => {
		updateIndex(newIndex);
		showPreview(commentsAtTime[newIndex], commentsAtTime.length, newIndex);
		const newText = document.querySelector(".yts-preview-text");
		if (newText) newText.scrollTop = 0;
	};

	if (textElement && textElement.scrollHeight > textElement.clientHeight) {
		const slack = 1; // px of rounding slack when testing for the ends
		const atTop = textElement.scrollTop <= slack;
		const atBottom =
			textElement.scrollTop + textElement.clientHeight >=
			textElement.scrollHeight - slack;

		if ((deltaY > 0 && !atBottom) || (deltaY < 0 && !atTop)) {
			textElement.scrollBy({ top: deltaY, left: 0, behavior: "auto" });
			return;
		}

		if (commentsAtTime.length > 1 && Math.abs(deltaY) >= SWITCH_THRESHOLD) {
			const direction = deltaY > 0 ? 1 : -1;
			const newIndex =
				(currentIndex + direction + commentsAtTime.length) %
				commentsAtTime.length;
			switchTo(newIndex);
		}
		return;
	}

	if (commentsAtTime.length > 1 && Math.abs(deltaY) >= SWITCH_THRESHOLD) {
		const direction = deltaY > 0 ? 1 : -1;
		const newIndex =
			(currentIndex + direction + commentsAtTime.length) %
			commentsAtTime.length;
		switchTo(newIndex);
	}
}

/**
 * Returns a function that opens a comment on YouTube in a new tab and ignores repeat calls within 400 ms, so one
 * click opens one tab.
 */
function createDebouncedCommentOpener() {
	let lastOpenedAt = 0;
	const DEBOUNCE_MS = 400;

	return (comment) => {
		const now = Date.now();
		if (now - lastOpenedAt < DEBOUNCE_MS) return;
		lastOpenedAt = now;

		const videoId = activeVideoId || getVideoId();
		const commentId = comment?.commentId;
		if (videoId && commentId) {
			window.open(
				`https://www.youtube.com/watch?v=${videoId}&lc=${commentId}`,
				"_blank",
			);
		}
	};
}

/**
 * Our dots layer is a child of the controls container, next to the progress bar rather than inside it: YouTube
 * empties and rebuilds the progress bar's own children at will.
 */
function getDotsMountPoint(player) {
	return player?.querySelector(".ytp-chrome-bottom") || player || null;
}

/** The dots layer, created on first use in the mount point. */
function getOrCreateDots() {
	const mount = getDotsMountPoint(getPlayer());
	if (!mount) return null;

	let dots = mount.querySelector(":scope > .yts-dots");
	if (!dots) {
		dots = document.createElement("div");
		dots.classList.add("yts-dots");
		mount.insertAdjacentElement("afterbegin", dots);
		log("mounted dots layer in", mount.className || mount.tagName);
	}
	return dots;
}

/**
 * Sizes the layer to sit exactly on YouTube's progress bar, whatever the player layout is. Does nothing when the
 * position has not changed.
 */
function layoutDots(dots) {
	const progressBar = getProgressBar();
	const parent = dots.parentElement;
	if (!progressBar || !parent) return;

	const pb = progressBar.getBoundingClientRect();
	if (!(pb.width > 0)) return;
	const pr = parent.getBoundingClientRect();
	if (!(pr.width > 0)) return; // controls hidden (e.g. player still in miniplayer layout): try again later

	const left = pb.left - pr.left;
	const top = pb.top - pr.top;
	const height = Math.max(pb.height, 3);
	const key = [left, top, pb.width, height].map(Math.round).join(",");
	if (dots.dataset.layout === key) return;

	dots.dataset.layout = key;
	log(
		"dots layer layout",
		key,
		"| progress bar inside our controls:",
		parent.contains(progressBar),
	);
	dots.style.left = left + "px";
	dots.style.top = top + "px";
	dots.style.width = pb.width + "px";
	dots.style.height = height + "px";
}

/** Removes the dots layer, forgets the dots and hides the preview. */
function removeDots() {
	document.querySelectorAll(".yts-dots").forEach((dots) => dots.remove());
	dotEntries = [];
	hidePreview();
}

/**
 * After miniplayer use the player can hold several .ytp-progress-bar (the miniplayer's comes first, hidden); prefer
 * the visible one in the main controls, or the dots land in the wrong place.
 */
function getProgressBar(player = getPlayer()) {
	if (!player) return null;
	const all = [...player.querySelectorAll(".ytp-progress-bar")];
	const shown = (el) =>
		el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
	return (
		all.find((el) => el.closest(".ytp-chrome-bottom") && shown(el)) ||
		all.find((el) => shown(el)) ||
		all.find((el) => el.closest(".ytp-chrome-bottom")) ||
		all[0] ||
		null
	);
}

/** Whether an element is shown: it has a box and is not visibility: hidden. */
function isElementVisible(el) {
	return (
		!!el &&
		el.getClientRects().length > 0 &&
		getComputedStyle(el).visibility !== "hidden"
	);
}

// ---- Hover preview card ----
// The card shown above a hovered dot: where it goes, how big it is and what it contains.

/**
 * YouTube's own hover tooltip (time and thumbnail), but only while it is actually on screen. The preview does not
 * depend on it: it is used as an anchor so the preview can sit above it.
 */
function getTooltip() {
	const player = getPlayer();
	if (!player) return null;
	for (const tooltip of player.querySelectorAll(".ytp-tooltip")) {
		if (isElementVisible(tooltip)) return tooltip;
	}
	return null;
}

// The width of YouTube's tooltip as a fraction of the progress bar's width, remembered while the tooltip is showing.
// YouTube hides the tooltip at times while the preview is still up (for example with the cursor just above the bar);
// the card then keeps its size instead of jumping to a different width, and still follows resizes and fullscreen.
let tooltipWidthRatio = null;

/**
 * The width the preview should have: the width chosen in the options (never wider than the progress bar), else the
 * width of YouTube's tooltip while it is showing, else the width it had last time (scaled to the current progress
 * bar), else 320 px when it has never been seen.
 */
function getTooltipBgWidth() {
	const barWidth = getProgressBar()?.getBoundingClientRect().width;
	if (PREVIEW_WIDTH) {
		return Math.min(PREVIEW_WIDTH, barWidth > 0 ? barWidth : Infinity);
	}

	const tooltipBg = getTooltip()?.querySelector(".ytp-tooltip-bg");
	if (tooltipBg) {
		const rect = tooltipBg.getBoundingClientRect();
		if (rect?.width > 0) {
			if (barWidth > 0) tooltipWidthRatio = rect.width / barWidth;
			return rect.width;
		}
	}

	if (tooltipWidthRatio && barWidth > 0) return tooltipWidthRatio * barWidth;
	return 320; // the tooltip has not been seen yet
}

/**
 * Sets the preview's width: a width chosen in the options as it is, otherwise the measured width plus a few pixels,
 * kept within any CSS min and max width (the card has none today).
 */
function applyPreviewWidth(preview, measuredWidth) {
	if (PREVIEW_WIDTH) {
		preview.style.width = Math.round(measuredWidth) + "px";
		return;
	}
	let w = measuredWidth + 5;

	const computed = window.getComputedStyle(preview);
	const minW = parseFloat(computed.minWidth) || 0;
	const maxW = parseFloat(computed.maxWidth) || Infinity;

	if (minW > 0) w = Math.max(w, minW);
	if (maxW > 0 && isFinite(maxW)) w = Math.min(w, maxW);

	preview.style.width = Math.round(w) + "px";
}

/**
 * Shows the preview card for one comment, with "N of M comments" when several share the time, sizes it and starts
 * keeping it in place.
 */
function showPreview(timeComment, totalComments = 1, currentIndex = 0) {
	if (!getPlayer()) return;

	const preview = getOrCreatePreview();
	preview.style.display = "";
	preview.style.transform = "translateY(0) scale(1)";

	preview.querySelector(".yts-preview-avatar").src =
		timeComment.authorAvatar || "";
	fillAuthorName(preview.querySelector(".yts-preview-name"), timeComment);

	const metaNode = preview.querySelector(".yts-preview-meta");
	const metaText = buildMetaText(timeComment);
	metaNode.textContent = metaText;
	metaNode.style.display = metaText ? "" : "none";

	const textNode = preview.querySelector(".yts-preview-text");
	textNode.innerHTML = "";

	const rawText = timeComment.text || "";
	const trimmedText = rawText.trim();
	const safeText = trimmedText || "(no comment text)";
	const safeFragment = timeComment.timestamp || "";

	// trim() removes leading whitespace, so formatting offsets have to move with it
	const leadingTrimmed = rawText.length - rawText.trimStart().length;
	const shiftRuns = (runs) =>
		trimmedText
			? (runs || []).map((r) => ({
					...r,
					start: r.start - leadingTrimmed,
					end: r.end - leadingTrimmed,
				}))
			: [];
	const styles = shiftRuns(timeComment.styles);
	const emojis = shiftRuns(timeComment.emojis);

	textNode.style.opacity = safeText === "(no comment text)" ? "0.88" : "1";
	textNode.appendChild(
		highlightTextFragment(safeText, safeFragment, styles, emojis),
	);

	const navIndicator = preview.querySelector(".yts-preview-nav");
	if (totalComments > 1) {
		navIndicator.textContent = `${currentIndex + 1} of ${totalComments} comments`;
		navIndicator.style.display = "block";
	} else {
		navIndicator.style.display = "none";
	}

	const measured = getTooltipBgWidth();
	applyPreviewWidth(preview, measured);

	// The card is a flex column (see CSS): header and button keep their size and the text area scrolls. Only the cap
	// (PREVIEW_MAX_HEIGHT) is set, grown by the extra header height from the stats line, so the text area is the same
	// with or without stats.
	const headerNode = preview.querySelector(".yts-preview-author");
	const avatarSize = 24; // the avatar's CSS width/height; the header is this tall without stats
	const statsExtra = Math.max(0, headerNode.offsetHeight - avatarSize);
	preview.style.height = "";
	preview.style.minHeight = "40px"; // so a one-word comment does not collapse the card
	preview.style.maxHeight = PREVIEW_MAX_HEIGHT + statsExtra + "px";

	preview.dataset.measuredWidth = String(Math.round(measured));
	layoutPreview(preview);
	startPreviewLayoutLoop();
}

/**
 * Where the preview goes relative to YouTube's thumbnail tooltip (`anchor`, or a point at the hovered dot while the
 * tooltip is hidden). A chosen side, right or left, is used if the card fits there inside the progress bar. If not,
 * PREVIEW_FALLBACK decides: the opposite side if that fits, otherwise above. Returns { side, x }, where x is the
 * card's left edge for "right" and "left" and null for "above".
 */
function placePreviewBeside(anchor, width, barRect) {
	const gap = 10; // px between the card and the tooltip
	const spots = {
		right: anchor.right + gap,
		left: anchor.left - gap - width,
	};
	const fits = {
		right: spots.right + width <= barRect.right,
		left: spots.left >= barRect.left,
	};
	let side = PREVIEW_PLACEMENT;
	if (side !== "above" && !fits[side]) {
		const opposite = side === "right" ? "left" : "right";
		side =
			PREVIEW_FALLBACK === "opposite" && fits[opposite] ? opposite : "above";
	}
	return { side, x: spots[side] ?? null };
}

/**
 * Places the preview next to YouTube's thumbnail tooltip as the placement setting says. Above is centred on the
 * hovered dot and clamped to the progress bar; right and left sit beside the tooltip, level with its bottom edge.
 * Everything is measured from the live DOM each time.
 */
function layoutPreview(preview) {
	const player = getPlayer();
	const progressBar = getProgressBar(player);
	if (!player || !progressBar) return;

	const playerRect = player.getBoundingClientRect();
	const barRect = progressBar.getBoundingClientRect();
	const tooltip = getTooltip();
	const tooltipRect = tooltip ? tooltip.getBoundingClientRect() : null;

	const measured = getTooltipBgWidth();
	if (String(Math.round(measured)) !== preview.dataset.measuredWidth) {
		applyPreviewWidth(preview, measured);
		preview.dataset.measuredWidth = String(Math.round(measured));
	}
	const width = preview.getBoundingClientRect().width || measured;
	const half = width / 2;

	let centerX;
	if (hoveredDot?.isConnected) {
		const dotRect = hoveredDot.getBoundingClientRect();
		centerX = dotRect.left + dotRect.width / 2;
	} else if (tooltipRect) {
		centerX = tooltipRect.left + tooltipRect.width / 2;
	} else {
		centerX = barRect.left + barRect.width / 2;
	}
	const dotCenterX = centerX; // before the card is kept inside the progress bar
	centerX = Math.min(
		Math.max(centerX, barRect.left + half),
		barRect.right - half,
	);

	const hasTooltip = tooltipRect && tooltipRect.height > 0;
	const anchorTop = hasTooltip ? tooltipRect.top : barRect.top;

	// Beside the tooltip (or beside the dot while the tooltip is hidden), when that side has room
	const anchor = hasTooltip
		? tooltipRect
		: { left: dotCenterX, right: dotCenterX, bottom: barRect.top - 12 };
	const beside = placePreviewBeside(anchor, width, barRect);
	if (beside.side !== "above") {
		// 2 = the card's border
		preview.style.left = Math.round(beside.x - playerRect.left - 2) + "px";
		preview.style.bottom = Math.round(playerRect.bottom - anchor.bottom) + "px";
		return;
	}

	// 2 = the card's border
	preview.style.left = Math.round(centerX - half - playerRect.left - 2) + "px";
	preview.style.bottom =
		Math.round(
			playerRect.bottom - anchorTop + 10 + 12, // gap above YouTube's tooltip: card margin + tooltip margin
		) + "px";
}

/** Keeps the preview in place while it is visible (mouse moves, thumbnail loads, resize, fullscreen). */
function startPreviewLayoutLoop() {
	if (previewRaf) return;
	const tick = () => {
		previewRaf = 0;
		const preview = document.querySelector(".yts-preview");
		if (!preview || preview.style.display === "none" || !preview.isConnected)
			return;

		// A dot that was rebuilt while hovered never gets its mouseleave
		if (hoveredDot && !hoveredDot.isConnected) {
			hidePreview();
			return;
		}
		layoutPreview(preview);
		previewRaf = requestAnimationFrame(tick);
	};
	previewRaf = requestAnimationFrame(tick);
}

/**
 * The preview card, created on first use. It lives in our own layer inside the player, not inside YouTube's tooltip.
 */
function getOrCreatePreview() {
	const player = getPlayer();
	if (!player) return document.createElement("div");

	document.querySelectorAll(".yts-preview-host").forEach((host) => {
		if (host.parentElement !== player) host.remove();
	});

	let host = player.querySelector(":scope > .yts-preview-host");
	if (!host) {
		host = document.createElement("div");
		host.classList.add("yts-preview-host");
		player.appendChild(host);
	}

	let preview = host.querySelector(".yts-preview");
	if (!preview) {
		preview = createPreviewElement();
		host.appendChild(preview);
	}
	return preview;
}

/**
 * Builds the empty preview card: the author line (avatar, name, stats), the text area and the "N of M comments" line.
 * The wheel scrolls the text when it can.
 */
function createPreviewElement() {
	const preview = document.createElement("div");
	preview.classList.add("yts-preview");

	const authorElement = document.createElement("div");
	authorElement.classList.add("yts-preview-author");
	preview.appendChild(authorElement);

	const avatarElement = document.createElement("img");
	avatarElement.classList.add("yts-preview-avatar");
	authorElement.appendChild(avatarElement);

	// Name and the gray stats line form one column, so the avatar centres against both of them
	const whoElement = document.createElement("div");
	whoElement.classList.add("yts-preview-who");
	authorElement.appendChild(whoElement);

	const nameElement = document.createElement("span");
	nameElement.classList.add("yts-preview-name");
	whoElement.appendChild(nameElement);

	const metaElement = document.createElement("div");
	metaElement.classList.add("yts-preview-meta");
	metaElement.style.display = "none";
	whoElement.appendChild(metaElement);

	const textElement = document.createElement("div");
	textElement.classList.add("yts-preview-text");
	preview.appendChild(textElement);

	const navElement = document.createElement("div");
	navElement.classList.add("yts-preview-nav");
	navElement.style.display = "none";
	preview.appendChild(navElement);

	textElement.addEventListener(
		"wheel",
		(ev) => {
			if (textElement.scrollHeight > textElement.clientHeight) {
				if (ev.cancelable) ev.preventDefault();
				textElement.scrollBy({ top: ev.deltaY, left: 0, behavior: "auto" });
			}
		},
		{ passive: false },
	);

	return preview;
}

/**
 * The preview's comment text as a styled fragment: the hovered timestamp is highlighted and any other real timestamp
 * is coloured. Unlike in overlays they do not seek.
 */
function highlightTextFragment(text, fragment, styles, emojis) {
	const safeText = String(text);
	const safeFragment = String(fragment);

	return createStyledFragment(
		safeText,
		styles,
		(ts) => {
			const isActive = !!safeFragment && ts === safeFragment;
			if (!isActive && parseTimestampToSeconds(ts) == null) return null;

			const span = document.createElement("span");
			span.classList.add(
				isActive ? "yts-preview-text-stamp" : "yts-preview-text-link",
			);
			return span;
		},
		emojis,
	);
}

/** Hides the preview and clears the hover. */
function hidePreview() {
	hoveredEntry?.el.classList.remove("yts-dot-hover");
	hoveredEntry = null;
	hoveredDot = null;
	document.querySelectorAll(".yts-preview").forEach((preview) => {
		preview.style.display = "none";
	});
}

// ---- Small helpers ----
// Wheel throttling and URL parsing.

/**
 * Wraps a wheel handler so the page does not scroll, the movements are added up, and the handler runs once per frame
 * with the total.
 */
function withWheelThrottle(callback) {
	let deltaYAcc = 0;
	let afRequested = false;

	return (e) => {
		e.stopPropagation();
		if (e.cancelable) e.preventDefault();
		deltaYAcc += e.deltaY;

		if (afRequested) return;
		afRequested = true;

		window.requestAnimationFrame(() => {
			callback(deltaYAcc);
			deltaYAcc = 0;
			afRequested = false;
		});
	};
}

/** The query parameters of a URL as an object (values are not decoded). */
function parseParams(href) {
	const paramString = href.split("#")[0].split("?")[1];
	const params = {};

	if (paramString) {
		for (const kv of paramString.split("&")) {
			const [key, value] = kv.split("=");
			params[key] = value;
		}
	}
	return params;
}

// ---- Start-up ----
// Listeners that keep the add-on in step with YouTube's page, and the first sync().

// Navigation events only *nudge* sync(); the timer below is the safety net for when YouTube
// changes the page without firing them (or fires them in an unexpected order).
window.addEventListener("yt-navigate-start", () => {
	hidePreview();
});

window.addEventListener("yt-navigate-finish", () => {
	sync();
});

window.addEventListener("popstate", () => {
	sync();
});

// timeupdate doesn't bubble, but a capture listener on document sees it from any <video>.
// This survives YouTube swapping or re-parenting the video element (miniplayer, ads...).
document.addEventListener(
	"timeupdate",
	(event) => {
		const target = event.target;
		if (
			!commentsReady ||
			!target ||
			target.tagName !== "VIDEO" ||
			!target.closest("#movie_player")
		)
			return;
		handleTimeUpdate(event);
	},
	true,
);

window.addEventListener("resize", scheduleReattach);
document.addEventListener("fullscreenchange", scheduleReattach);

setInterval(() => {
	if (!document.hidden) sync();
}, 500); // re-check the page twice a second

sync();
