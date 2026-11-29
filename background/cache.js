/**
 * @fileoverview Persistent cache of finished scans in storage.local, so reopening a video costs no new requests or
 * quota. It stores only comments that contain a timestamp (the timestamps are worked out again on read). Records
 * expire after the chosen time, and the cache stays under a size and count limit by dropping the oldest first.
 * Runs in: the background script. Used by: background.js to save and reuse scans.
 */

// Keep in sync: options/options.js writes out the same two key names (it cannot import this file) to show and clear
// saved scans; change them in both.
const PREFIX = "scanCache:";
const INDEX_KEY = "scanCacheIndex"; // { [videoId]: { at, bytes } }
const FORMAT = 1; // bump when the record layout changes: older records are then ignored

// Exported so tests can use small limits.
export const limits = { maxBytes: 8 * 1024 * 1024, maxVideos: 150 };

// Keep in sync: options/options.js lists the same choices for the "Saved scans" dropdown.
const HOUR = 60 * 60 * 1000;
export const TTL_CHOICES = {
	off: 0,
	"1h": HOUR,
	"6h": 6 * HOUR,
	"1d": 24 * HOUR,
	"1w": 7 * 24 * HOUR,
};

/** How long a saved scan may be reused, in ms. The setting is absent for the default (one day), and "off" gives 0. */
export function ttlMs(setting) {
	if (setting === undefined || setting === null || setting === "")
		return TTL_CHOICES["1d"];
	return TTL_CHOICES[setting] ?? TTL_CHOICES["1d"];
}

/**
 * A short hash (FNV-1a, in base 36) of a settings string, so a saved record can be matched to the settings it was
 * made with without storing anything sensitive: the API key is part of those settings.
 */
export function fingerprint(text) {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}

/** The index of saved records, { videoId: { at, bytes } }; empty when it is missing or unreadable. */
async function readIndex() {
	try {
		const { [INDEX_KEY]: index } = await browser.storage.local.get(INDEX_KEY);
		return index && typeof index === "object" && !Array.isArray(index)
			? index
			: {};
	} catch (e) {
		return {};
	}
}

/**
 * The saved record when it exists, was made with the same settings and has not expired (an expired one is deleted).
 * Any problem gives null, so the caller simply scans again.
 */
export async function loadCached(videoId, signature, ttl, now = Date.now()) {
	if (!(ttl > 0)) return null;
	try {
		const key = PREFIX + videoId;
		const { [key]: record } = await browser.storage.local.get(key);
		if (!record || record.format !== FORMAT) return null;
		if (record.signature !== signature) return null;
		if (!Array.isArray(record.comments)) return null;
		if (!(now - record.savedAt <= ttl)) {
			await removeVideos([videoId]);
			return null;
		}
		return record;
	} catch (e) {
		return null;
	}
}

/**
 * Saves a scan and returns true if it was stored. A record that is too big, or a storage failure, just means the next
 * visit scans again. Room is made first by dropping expired records, then the oldest until the cache fits.
 */
export async function saveCached(
	{ videoId, signature, comments, meta },
	ttl,
	now = Date.now(),
) {
	if (!(ttl > 0)) return false;
	try {
		const record = {
			format: FORMAT,
			videoId,
			signature,
			savedAt: now,
			meta,
			comments,
		};
		const bytes = JSON.stringify(record).length;
		if (bytes > limits.maxBytes / 2) return false; // one record must not push everything else out

		const index = await readIndex();
		index[videoId] = { at: now, bytes };

		// expired records first, then the oldest until the cache fits
		const drop = [];
		for (const [id, entry] of Object.entries(index)) {
			if (id !== videoId && !(now - entry.at <= ttl)) drop.push(id);
		}
		const alive = () =>
			Object.entries(index).filter(([id]) => !drop.includes(id));
		const byAge = () => alive().sort((a, b) => a[1].at - b[1].at);
		let total = () => alive().reduce((sum, [, e]) => sum + (e.bytes || 0), 0);
		while (
			(total() > limits.maxBytes || alive().length > limits.maxVideos) &&
			alive().length > 1
		) {
			const [oldestId] = byAge().find(([id]) => id !== videoId) ?? [];
			if (!oldestId) break;
			drop.push(oldestId);
		}
		for (const id of drop) delete index[id];

		await browser.storage.local.set({ [PREFIX + videoId]: record });
		if (drop.length)
			await browser.storage.local.remove(drop.map((id) => PREFIX + id));
		await browser.storage.local.set({ [INDEX_KEY]: index });
		return true;
	} catch (e) {
		return false;
	}
}

/** Deletes saved records and their index entries. Failures are ignored. */
async function removeVideos(ids) {
	try {
		await browser.storage.local.remove(ids.map((id) => PREFIX + id));
		const index = await readIndex();
		for (const id of ids) delete index[id];
		await browser.storage.local.set({ [INDEX_KEY]: index });
	} catch (e) {
		// nothing to do: the record just stays until it is overwritten or evicted
	}
}

/**
 * Deletes every saved scan and the index, and returns how many scans were deleted. Not used by the add-on yet: the
 * options page has its own copy.
 */
export async function clearCache() {
	const all = await browser.storage.local.get(null);
	const keys = Object.keys(all).filter(
		(k) => k.startsWith(PREFIX) || k === INDEX_KEY,
	);
	if (keys.length) await browser.storage.local.remove(keys);
	return keys.filter((k) => k.startsWith(PREFIX)).length;
}

/** { videos, bytes } of what is saved. Not used by the add-on yet: the options page has its own copy. */
export async function cacheStats() {
	const index = await readIndex();
	const entries = Object.values(index);
	return {
		videos: entries.length,
		bytes: entries.reduce((sum, e) => sum + (e.bytes || 0), 0),
	};
}
