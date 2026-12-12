/**
 * Incremental Rolling Caption Segmenter for Windows 11 LiveCaptions.
 *
 * Windows 11 LiveCaptions exposes a rolling multi-sentence string in `CaptionsTextBlock`
 * where:
 *  - New words stream into the tail and the last few words may be slightly revised by ASR;
 *  - Newlines or terminal punctuation (`.`, `?`, `!`, `。`, `？`, `！`) mark sentence breaks;
 *  - Very old lines at the top eventually scroll out of the UIA buffer;
 *  - Startup placeholders ("Ready to caption" / "准备就绪，可显示实时字幕") appear when idle.
 */

const IDLE_PLACEHOLDER_PATTERNS = [
  /^ready to (?:show live )?caption/i,
  /^live captions are ready/i,
  /^准备就绪[，,\s]*可显示实时字幕/,
  /^已准备好在.+显示实时字幕/,
  /^已准备就绪.*实时字幕/,
  /^实时字幕已准备就绪/,
  /^正在准备实时字幕/
];

export function isSystemIdlePlaceholder(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.length > 80) return false;
  return IDLE_PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed));
}

function normalizeCaptionBuffer(raw) {
  return String(raw || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Splits an uncommitted tail into `{ committed: string[], active: string }`.
 * Commits completed lines (before `\n`), completed sentences ending in terminal punctuation
 * once reasonably sized, or overly long run-on clauses at natural pause punctuation.
 */
export function splitTailSentences(tail, { minSentenceChars = 2, maxLiveChars = 135 } = {}) {
  const committed = [];
  let rest = String(tail || "").trimStart();

  while (rest.length > 0) {
    // 1. Hard newline break from LiveCaptions speaker/pause segmentation
    const nlIdx = rest.indexOf("\n");
    if (nlIdx >= 0 && nlIdx <= maxLiveChars) {
      const before = rest.slice(0, nlIdx).trim();
      const after = rest.slice(nlIdx + 1).trimStart();
      if (before) committed.push(before);
      rest = after;
      continue;
    }

    // 2. Terminal punctuation followed by further speech (so ASR finished punctuating it)
    let splitPos = -1;
    for (let i = 0; i < Math.min(rest.length - 1, maxLiveChars); i++) {
      const ch = rest[i];
      if (!/[.?!。？！…]/.test(ch)) continue;
      let closeEnd = i + 1;
      while (closeEnd < rest.length && /[.?!。？！…]/.test(rest[closeEnd])) closeEnd++;
      while (closeEnd < rest.length && /["')\]”’」』）]/.test(rest[closeEnd])) {
        closeEnd += 1;
      }
      const isCjkTerm = ch === "。" || ch === "？" || ch === "！" || ch === "…";
      const isLatinTerm =
        (ch === "." || ch === "?" || ch === "!") &&
        closeEnd < rest.length &&
        rest[closeEnd] === " ";

      if (isCjkTerm || isLatinTerm) {
        // Avoid splitting common abbreviations like "Mr. ", "Prof. ", "U.S. ", "etc. " or decimals
        if (ch === ".") {
          const prefix = rest.slice(Math.max(0, i - 8), i + 1);
          if (/\b(?:Mr|Ms|Mrs|Dr|Prof|Inc|Ltd|Co|etc|vs|Fig|Vol|St|Jr|Sr|e\.g|i\.e|eg|ie)\.$/i.test(prefix)) {
            continue;
          }
          if (/\b[A-Z]\.$/.test(prefix)) continue;
          if (/(?:\bNo|\d)\.$/i.test(prefix) && /^\s*\d/.test(rest.slice(closeEnd))) continue;
        }
        if (closeEnd >= minSentenceChars && /[\p{L}\p{N}]/u.test(rest.slice(0, i))) {
          splitPos = closeEnd;
          break;
        }
      }
    }

    if (splitPos > 0) {
      const restAfter = rest.slice(splitPos).trimStart();
      // Only commit immediately when the next sentence has already started (at least 2 chars)
      // so ASR won't revise the punctuation away on the next frame.
      if (restAfter.length >= 2) {
        const sentence = rest.slice(0, splitPos).trim();
        if (sentence) committed.push(sentence);
        rest = restAfter;
        continue;
      }
    }

    // 3. Run-on unpunctuated speech protection: split at comma / space if exceeding maxLiveChars
    if (rest.length > maxLiveChars) {
      let softCut = -1;
      const searchStart = Math.floor(maxLiveChars * 0.45);
      const searchEnd = maxLiveChars;
      for (let i = searchEnd; i >= searchStart; i--) {
        const ch = rest[i];
        if (ch === "，" || ch === "；" || ch === "、" || ch === "," || ch === ";") {
          softCut = i + 1;
          break;
        }
      }
      if (softCut < 0) {
        for (let i = searchEnd; i >= searchStart; i--) {
          if (rest[i] === " ") {
            softCut = i + 1;
            break;
          }
        }
      }
      if (softCut < 0) softCut = maxLiveChars;
      if (softCut > 0 && softCut < rest.length) {
        const prevCode = rest.charCodeAt(softCut - 1);
        const nextCode = rest.charCodeAt(softCut);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          softCut -= 1;
        }
      }
      if (softCut <= 0) softCut = Math.min(rest.length, 2);

      const chunk = rest.slice(0, softCut).trim();
      if (chunk) committed.push(chunk);
      rest = rest.slice(softCut).trimStart();
      continue;
    }

    break;
  }

  return { committed, active: rest.trim() };
}

function endsWithSentencePunctuation(text) {
  return /[.,?!;，；。？！…]["')\]”’」』）]*\s*$/.test(String(text || ""));
}

function stripOrphanLeadingPunctuation(tail, matchedPrefix) {
  const s = String(tail || "").trimStart();
  if (!s || endsWithSentencePunctuation(matchedPrefix)) return s;
  return s.replace(/^(?:[，；。？！…]+|[.,?!;]+(?:\s+|$))/, "").trimStart();
}

function isWordBoundaryChar(ch) {
  return !ch || /[\s.,?!;，；。？！…"'()[\]”’」』）]/.test(ch);
}
export class CaptionSegmenter {
  constructor(options = {}) {
    this.minSentenceChars = options.minSentenceChars ?? 2;
    this.maxLiveChars = options.maxLiveChars ?? 135;
    this.reset();
  }

  reset() {
    this.committedPrefix = "";
    this.anchorTail = "";
    this.activeText = "";
    this.activeStartedAt = 0;
    this.lastUpdatedAt = 0;
    this.lastRawBuffer = "";
    this.seq = 0;
  }

  discardCurrentBuffer() {
    const buffer = this.lastRawBuffer;
    this.reset();
    this.lastRawBuffer = buffer;
    // Match the old buffer or its scroll-off prefix. A common ending inside
    // an unrelated new utterance must not hide that utterance after a clear.
    this.committedPrefix = buffer;
  }

  /**
   * Locate the uncommitted tail inside `normalized` relative to previously committed text.
   */
  _extractUncommittedTail(normalized) {
    if (!this.committedPrefix && !this.anchorTail) {
      return normalized;
    }

    // Fast path: exact prefix match
    if (this.committedPrefix && normalized.startsWith(this.committedPrefix)) {
      const rawTail = normalized.slice(this.committedPrefix.length);
      return stripOrphanLeadingPunctuation(rawTail, this.committedPrefix);
    }

    // Case-insensitive / minor punctuation revision near boundary
    if (this.committedPrefix && normalized.length >= this.committedPrefix.length - 6) {
      const head = normalized.slice(0, this.committedPrefix.length);
      if (head.toLowerCase() === this.committedPrefix.toLowerCase()) {
        const rawTail = normalized.slice(this.committedPrefix.length);
        return stripOrphanLeadingPunctuation(rawTail, head);
      }
    }

    // Trailing punctuation revision on committedPrefix (e.g. "Hello world." -> "Hello world, next")
    const trimmedPrefix = this.committedPrefix.replace(/[.,?!;，；。？！…\s]+$/, "");
    const normLower = normalized.toLowerCase();
    if (trimmedPrefix.length >= 2) {
      const tpLower = trimmedPrefix.toLowerCase();
      if (normalized.startsWith(trimmedPrefix) || normLower.startsWith(tpLower)) {
        const afterChar = normalized[trimmedPrefix.length] || "";
        if (isWordBoundaryChar(afterChar)) {
          const rawTail = normalized.slice(trimmedPrefix.length);
          this.committedPrefix = normalized.slice(0, trimmedPrefix.length);
          return stripOrphanLeadingPunctuation(rawTail, "");
        }
      }
    }

    // Scroll-off suffix overlap at start of `normalized` (prevents lastIndexOf from jumping past
    // intermediate lines when a short line repeats later in the buffer)
    const overlapSource = trimmedPrefix || this.anchorTail;
    if (overlapSource) {
      const overlapLower = overlapSource.toLowerCase();
      const minOverlap = Math.min(overlapSource.length, 4);
      for (let start = 1; start <= overlapSource.length - minOverlap; start++) {
        const suffixLen = overlapSource.length - start;
        const prevChar = overlapSource[start - 1];
        if (suffixLen < 12 && !isWordBoundaryChar(prevChar)) continue;
        const suffix = overlapSource.slice(start);
        const suffixLower = overlapLower.slice(start);
        let matched = false;
        if (normalized.startsWith(suffix)) {
          matched = true;
        } else if (suffixLen >= 6 && normLower.startsWith(suffixLower)) {
          matched = true;
        }
        if (matched) {
          const afterChar = normalized[suffixLen] || "";
          if (suffixLen >= 12 || isWordBoundaryChar(afterChar)) {
            this.committedPrefix = normalized.slice(0, suffixLen);
            const rawTail = normalized.slice(suffixLen);
            return stripOrphanLeadingPunctuation(rawTail, "");
          }
        }
      }
    }

    // Anchor search (handles LiveCaptions dropping old top lines when buffer fills up,
    // or minor word edits earlier in the buffer)
    if (this.anchorTail) {
      const candidateLens = [...new Set([this.anchorTail.length, 48, 28, 16])]
        .filter((len) => len > 0 && this.anchorTail.length >= len)
        .sort((a, b) => b - a);
      for (const anchorLen of candidateLens) {
        const subAnchor = this.anchorTail.slice(-anchorLen);
        const idx = normalized.indexOf(subAnchor);
        if (
          idx >= 0 &&
          (anchorLen >= 12 ||
            (isWordBoundaryChar(normalized[idx - 1]) && isWordBoundaryChar(normalized[idx + subAnchor.length])))
        ) {
          this.committedPrefix = normalized.slice(0, idx + subAnchor.length);
          return stripOrphanLeadingPunctuation(normalized.slice(idx + subAnchor.length), subAnchor);
        }
        const lowerIdx = normLower.indexOf(subAnchor.toLowerCase());
        if (
          lowerIdx >= 0 &&
          (anchorLen >= 12 ||
            (isWordBoundaryChar(normalized[lowerIdx - 1]) &&
              isWordBoundaryChar(normalized[lowerIdx + subAnchor.length])))
        ) {
          this.committedPrefix = normalized.slice(0, lowerIdx + subAnchor.length);
          return stripOrphanLeadingPunctuation(
            normalized.slice(lowerIdx + subAnchor.length),
            normalized.slice(lowerIdx, lowerIdx + subAnchor.length)
          );
        }
      }
    }

    // Buffer was completely cleared or replaced (e.g. LiveCaptions restarted / switched source)
    this.committedPrefix = "";
    this.anchorTail = "";
    return normalized;
  }

  _advanceAnchor(fullNormalized, remainingActive) {
    if (!remainingActive) {
      this.committedPrefix = fullNormalized;
    } else {
      const idx = fullNormalized.lastIndexOf(remainingActive);
      if (idx >= 0) {
        this.committedPrefix = fullNormalized.slice(0, idx);
      }
    }
    const cleanCommitted = this.committedPrefix.trimEnd();
    this.anchorTail = cleanCommitted.slice(-72);
  }

  /**
   * Feed a raw `CaptionsTextBlock` snapshot.
   * @param {string} rawText
   * @param {number} now
   * @returns {{ idlePlaceholder: string | null, committed: Array<{ seq: number, sourceText: string, startedAt: number, createdAt: number }>, active: { sourceText: string, startedAt: number, updatedAt: number } | null, changed: boolean }}
   */
  ingest(rawText, now = Date.now()) {
    const normalized = normalizeCaptionBuffer(rawText);
    if (!normalized || isSystemIdlePlaceholder(normalized)) {
      const final = this.flushActive(now);
      this.lastRawBuffer = this.committedPrefix = this.anchorTail = "";
      return {
        idlePlaceholder: normalized || null,
        committed: final ? [final] : [],
        active: null,
        changed: Boolean(final)
      };
    }

    if (normalized === this.lastRawBuffer) {
      return {
        idlePlaceholder: null,
        committed: [],
        active: this.activeText
          ? { sourceText: this.activeText, startedAt: this.activeStartedAt, updatedAt: this.lastUpdatedAt }
          : null,
        changed: false
      };
    }

    this.lastRawBuffer = normalized;
    const tail = this._extractUncommittedTail(normalized);
    const { committed: rawCommitted, active } = splitTailSentences(tail, {
      minSentenceChars: this.minSentenceChars,
      maxLiveChars: this.maxLiveChars
    });

    const committedEntries = [];
    for (const sentence of rawCommitted) {
      if (!sentence) continue;
      this.seq += 1;
      committedEntries.push({
        seq: this.seq,
        sourceText: sentence,
        startedAt: this.activeStartedAt || now,
        createdAt: now
      });
      this.activeStartedAt = now;
    }

    const prevActive = this.activeText;
    this.activeText = active;
    if (active) {
      if (!prevActive || committedEntries.length > 0) {
        this.activeStartedAt = now;
      }
      if (prevActive !== active || committedEntries.length > 0) this.lastUpdatedAt = now;
    } else {
      this.activeStartedAt = 0;
    }

    this._advanceAnchor(normalized, active);

    return {
      idlePlaceholder: null,
      committed: committedEntries,
      active: this.activeText
        ? { sourceText: this.activeText, startedAt: this.activeStartedAt, updatedAt: this.lastUpdatedAt }
        : null,
      changed: committedEntries.length > 0 || prevActive !== this.activeText
    };
  }

  /**
   * Flush active tail into a committed sentence when speech pauses for `pauseCommitMs`.
   */
  flushOnSilence(now = Date.now(), pauseCommitMs = 1300) {
    if (now - this.lastUpdatedAt < pauseCommitMs) return null;
    return this.flushActive(now);
  }

  flushActive(now = Date.now()) {
    if (!this.activeText) return null;
    const text = this.activeText.trim();
    const startedAt = this.activeStartedAt || this.lastUpdatedAt || now;
    this.activeText = "";
    this.activeStartedAt = 0;
    this._advanceAnchor(this.lastRawBuffer, "");

    if (!text) return null;
    this.seq += 1;
    return {
      seq: this.seq,
      sourceText: text,
      startedAt,
      createdAt: now
    };
  }
}
