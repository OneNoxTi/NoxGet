import { AVAILABLE_TRACK_TAGS, migrateLegacyTemplate } from '../services/downloadManager.js';

const BOUNDARY_CHAR_RE = /[\s\\/\-_[\]().,]/;

// Returns true for spaces and punctuation symbols that render as gray cards.
export function isSymbolChar(ch) {
  return typeof ch === 'string' && ch.length === 1 && /^[^a-zA-Z0-9_%]$/.test(ch);
}

// Normalizes path separator characters for Windows templates.
export function normalizeSymbolChar(ch) {
  return ch === '/' ? '\\' : ch;
}

// Returns true when text ends with an unfinished multi-word tag label prefix such as `album `, `bit `, `sample `.
export function isMultiWordTagPrefix(text, availableTags = AVAILABLE_TRACK_TAGS) {
  const normalized = String(text ?? '').replace(/\u00a0/g, ' ');
  if (!normalized || !Array.isArray(availableTags) || availableTags.length === 0) return false;
  const match = normalized.match(/(?:^|[\s\\/\-_[\]().,])([a-zA-Z0-9_]+[\s()a-zA-Z0-9_]*)$/);
  if (!match) return false;
  const phrase = match[1].toLowerCase();
  if (!/[\s(]/.test(phrase)) return false;
  return availableTags.some((tag) => {
    const label = String(tag.label || '').toLowerCase();
    return label.startsWith(phrase) && label.length > phrase.length;
  });
}

function splitTextAndSymbols(rawText) {
  const parts = [];
  let buffer = '';
  const flush = () => {
    if (buffer) {
      parts.push({ type: 'text', value: buffer });
      buffer = '';
    }
  };

  for (const ch of String(rawText ?? '').replace(/\u00a0/g, ' ')) {
    if (isSymbolChar(ch)) {
      flush();
      parts.push({ type: 'sym', value: normalizeSymbolChar(ch) });
    } else {
      buffer += ch;
    }
  }
  flush();
  return parts;
}

// Parses a template string into `{ type: 'tag', key }`, `{ type: 'sym', value }`, and `{ type: 'text', value }` segments.
export function parseTemplateToSegments(template, availableTags = AVAILABLE_TRACK_TAGS) {
  const normalized = migrateLegacyTemplate(String(template ?? ''));
  if (!normalized) return [];

  const keyLookup = new Map();
  for (const tag of availableTags) {
    keyLookup.set(String(tag.key).toLowerCase(), tag.key);
  }

  const segments = [];
  const pushText = (text) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === 'text') {
      prev.value += text;
    } else {
      segments.push({ type: 'text', value: text });
    }
  };

  const pushRaw = (chunk) => {
    for (const part of splitTextAndSymbols(chunk)) {
      if (part.type === 'text') {
        pushText(part.value);
      } else {
        segments.push(part);
      }
    }
  };

  const tokenRe = /%([a-z0-9_]+)%/gi;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushRaw(normalized.slice(lastIndex, match.index));
    }
    const canonicalKey = keyLookup.get(match[1].toLowerCase());
    if (canonicalKey) {
      segments.push({ type: 'tag', key: canonicalKey });
    } else {
      pushRaw(match[0]);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushRaw(normalized.slice(lastIndex));
  }

  return segments;
}

// Filters and ranks available tags alphabetically with prefix matches first.
export function filterTagSuggestions(availableTags, query, allowEmpty = false) {
  const sorted = [...(Array.isArray(availableTags) ? availableTags : [])].sort((a, b) =>
    a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }),
  );
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) {
    return allowEmpty ? sorted : [];
  }

  const startsWith = [];
  const contains = [];
  for (const tag of sorted) {
    const labelLower = String(tag.label || '').toLowerCase();
    const keyLower = String(tag.key || '').toLowerCase();
    if (labelLower.startsWith(q) || keyLower.startsWith(q)) {
      startsWith.push(tag);
    } else if (labelLower.includes(q) || keyLower.includes(q)) {
      contains.push(tag);
    }
  }
  return [...startsWith, ...contains];
}

// Extracts the tag-autocomplete token around the caret position.
export function extractAutocompleteToken(value, caretPos, availableTags = [], afterText = '') {
  const text = String(value ?? '').replace(/\u00a0/g, ' ');
  const safeCaret = Math.max(
    0,
    Math.min(text.length, Number.isFinite(caretPos) ? caretPos : text.length),
  );
  const before = text.slice(0, safeCaret);
  const tail = afterText || text.slice(safeCaret);
  const maskedBefore = before.replace(/%[a-zA-Z0-9_]+%/g, (m) => ' '.repeat(m.length));

  // Case 1: Inside an unclosed `%...` token
  const percentMatch = maskedBefore.match(/%([a-zA-Z0-9_]*)$/);
  if (percentMatch) {
    const replaceStart = safeCaret - percentMatch[0].length;
    const afterClose = tail.match(/^[a-zA-Z0-9_]*%/);
    const replaceEnd = afterClose ? safeCaret + afterClose[0].length : safeCaret;
    return {
      query: percentMatch[1].toLowerCase(),
      replaceStart,
      replaceEnd,
      allowEmpty: true,
    };
  }

  // Case 2: Multi-word tag label prefix (e.g. "album a", "bit d", "explicit (")
  if (Array.isArray(availableTags) && availableTags.length > 0) {
    const multiMatch = before.match(/(?:^|[\s\\/\-_[\]().,])([a-zA-Z0-9_]+\s+[a-zA-Z0-9_()]*)$/);
    if (multiMatch) {
      const phrase = multiMatch[1];
      if (filterTagSuggestions(availableTags, phrase, false).length > 0) {
        return {
          query: phrase.toLowerCase(),
          replaceStart: safeCaret - phrase.length,
          replaceEnd: safeCaret,
          allowEmpty: false,
        };
      }
    }
  }

  // Case 3: Plain word at start or after a separator
  const wordMatch = before.match(/(?:^|[\s\\/\-_[\]().,])([a-zA-Z0-9_]+)$/);
  if (wordMatch) {
    const token = wordMatch[1];
    return {
      query: token.toLowerCase(),
      replaceStart: safeCaret - token.length,
      replaceEnd: safeCaret,
      allowEmpty: false,
    };
  }

  return null;
}

// Checks whether the text ending right at the caret is a complete tag token or label that should automatically convert into a tag card.
export function findAutoConvertMatch(
  beforeText,
  availableTags = AVAILABLE_TRACK_TAGS,
  { allowAmbiguous = false } = {},
) {
  const before = String(beforeText ?? '').replace(/\u00a0/g, ' ');
  if (!before || !Array.isArray(availableTags) || availableTags.length === 0) return null;

  const byKey = new Map();
  for (const tag of availableTags) {
    byKey.set(String(tag.key).toLowerCase(), tag);
  }

  // Priority 1: Explicit delimited tag (%year% or legacy {year})
  const explicitMatch = before.match(/(?:%([a-zA-Z0-9_]+)%|\{([a-zA-Z0-9_]+)\})$/);
  if (explicitMatch) {
    const migrated = migrateLegacyTemplate(explicitMatch[0]);
    const innerKey = migrated.slice(1, -1).toLowerCase();
    const tag = byKey.get(innerKey);
    if (tag) {
      return {
        tag,
        replaceStart: before.length - explicitMatch[0].length,
        replaceEnd: before.length,
        trailing: '',
      };
    }
  }

  const lowerBefore = before.toLowerCase();

  // Priority 2: Ambiguous exact tag followed by a non-continuation delimiter (e.g.
  const delimMatch = before.match(/(?:^|[\s\\/\-_[\]().,])([a-zA-Z0-9_]+)(\s*[\\/\-_[\]().,])$/);
  if (delimMatch && delimMatch[1].length >= 2) {
    const word = delimMatch[1];
    const trailing = delimMatch[2];
    const wordLower = word.toLowerCase();
    const candidateWithTrailing = `${wordLower}${trailing.toLowerCase()}`;
    const continuesLabel = availableTags.some((other) => {
      const otherLabel = String(other.label || '').toLowerCase();
      return otherLabel.startsWith(candidateWithTrailing) && otherLabel.length > candidateWithTrailing.length;
    });
    if (!continuesLabel) {
      const exactTag = availableTags.find(
        (t) =>
          String(t.label || '').toLowerCase() === wordLower ||
          String(t.key || '').toLowerCase() === wordLower,
      );
      if (exactTag) {
        return {
          tag: exactTag,
          replaceStart: before.length - word.length - trailing.length,
          replaceEnd: before.length,
          trailing,
        };
      }
    }
  }

  // Priority 3: Full typed tag label or key ending right at caret (min length 2)
  const candidates = [];
  for (const tag of availableTags) {
    const labelLower = String(tag.label || '').toLowerCase();
    const keyLower = String(tag.key || '').toLowerCase();
    if (labelLower.length >= 2) candidates.push({ candidate: labelLower, tag });
    if (keyLower.length >= 2 && keyLower !== labelLower) candidates.push({ candidate: keyLower, tag });
  }
  candidates.sort((a, b) => b.candidate.length - a.candidate.length);

  for (const { candidate, tag } of candidates) {
    if (!lowerBefore.endsWith(candidate)) continue;
    const startIdx = before.length - candidate.length;
    if (startIdx > 0 && !BOUNDARY_CHAR_RE.test(before[startIdx - 1])) continue;

    const isAmbiguous = availableTags.some((other) => {
      if (other.key === tag.key) return false;
      const otherLabel = String(other.label || '').toLowerCase();
      const otherKey = String(other.key || '').toLowerCase();
      return (
        (otherLabel.startsWith(candidate) && otherLabel.length > candidate.length) ||
        (otherKey.startsWith(candidate) && otherKey.length > candidate.length)
      );
    });

    if (!isAmbiguous || allowAmbiguous) {
      return {
        tag,
        replaceStart: startIdx,
        replaceEnd: before.length,
        trailing: '',
      };
    }
  }

  return null;
}

function serializeNodeTree(root) {
  let out = '';
  for (const child of root.childNodes) {
    if (child.nodeType === 3) {
      out += String(child.nodeValue || '').replace(/\u00a0/g, ' ').replace(/[\r\n]+/g, '');
    } else if (child.nodeType === 1) {
      if (child.classList?.contains('naming-tag-chip')) {
        const key = child.dataset?.tagKey;
        if (key) out += `%${key}%`;
      } else if (child.classList?.contains('naming-sym-chip')) {
        out += child.dataset?.symValue ?? '';
      } else if (child.tagName === 'BR') {
        continue;
      } else {
        out += serializeNodeTree(child);
      }
    }
  }
  return out;
}

// Initializes rich single-line `contenteditable` template editors.
export function initTemplateBuilders({ folderConfig, trackConfig, sharedTagsGridEl }) {
  const allBuilders = [];
  let activeBuilder = null;

  function setActiveBuilder(builder) {
    activeBuilder = builder;
    for (const b of allBuilders) {
      if (b.wrapEl) {
        b.wrapEl.classList.toggle('active-target', b === activeBuilder);
      }
    }
  }

  function setupTemplateEditor({
    builderTrackEl,
    resetButtonEl,
    pathPreviewEl,
    availableTags,
    getTemplate,
    setTemplate,
    resetTemplateToDefault,
    computePreview,
  }) {
    const editorEl = builderTrackEl;
    const wrapEl = editorEl?.closest?.('.folder-template-input-wrap') || null;
    const tagByKey = new Map(availableTags.map((t) => [t.key, t]));

    let lastRange = null;
    let matchedTags = [];
    let selectedSuggestionIdx = 0;
    let activeAutocomplete = null;

    const autocompleteEl = document.createElement('div');
    autocompleteEl.className = 'folder-tag-autocomplete hidden';
    autocompleteEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
    });
    document.body.appendChild(autocompleteEl);

    function syncPreview() {
      if (!editorEl || !pathPreviewEl) return;
      pathPreviewEl.textContent = computePreview(serializeNodeTree(editorEl));
    }

    function syncTemplateAndPreview() {
      if (!editorEl) return;
      const serialized = serializeNodeTree(editorEl);
      setTemplate(serialized);
      if (pathPreviewEl) {
        pathPreviewEl.textContent = computePreview(serialized);
      }
    }

    function updateStartsWithChip() {
      if (!editorEl) return;
      // Remove stray <br> left by Chromium so CSS :empty placeholder stays accurate.
      const hasMeaningful = Array.from(editorEl.childNodes).some((node) => {
        if (node.nodeType === 3) return node.nodeValue.length > 0;
        if (node.nodeType === 1) return node.tagName !== 'BR';
        return false;
      });
      if (!hasMeaningful) {
        editorEl.innerHTML = '';
        editorEl.classList.remove('starts-with-chip');
        return;
      }

      const firstMeaningful = Array.from(editorEl.childNodes).find((node) => {
        if (node.nodeType === 3) return node.nodeValue.length > 0;
        return node.nodeType === 1 && node.tagName !== 'BR';
      });
      const startsWithChip = Boolean(
        firstMeaningful &&
        firstMeaningful.nodeType === 1 &&
        firstMeaningful.classList.contains('naming-chip'),
      );
      editorEl.classList.toggle('starts-with-chip', startsWithChip);
    }

    function flattenUnexpectedNodes() {
      if (!editorEl) return;
      let changed = false;
      const children = Array.from(editorEl.childNodes);
      for (const node of children) {
        if (node.nodeType !== 1) continue;
        if (node.classList.contains('naming-chip')) continue;
        if (node.tagName === 'BR') {
          node.remove();
          changed = true;
          continue;
        }
        const frag = document.createDocumentFragment();
        while (node.firstChild) {
          frag.appendChild(node.firstChild);
        }
        editorEl.insertBefore(frag, node);
        node.remove();
        changed = true;
      }
      if (changed) {
        editorEl.normalize();
      }
    }

    function saveSelection() {
      if (!editorEl) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (editorEl.contains(range.commonAncestorContainer)) {
        lastRange = range.cloneRange();
      }
    }

    function placeCaretAfter(node) {
      if (!editorEl || !node || !node.parentNode) return;
      const index = editorFlowNodes().indexOf(node);
      if (index >= 0) {
        placeCaretAtBoundary(index + 1);
        return;
      }
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      lastRange = range.cloneRange();
    }

    function isFlowNode(node) {
      return node.nodeType === 1 || (node.nodeType === 3 && (node.nodeValue || '').length > 0);
    }

    function editorFlowNodes() {
      return Array.from(editorEl.childNodes).filter(isFlowNode);
    }

    // Number of blocks left of the caret: the boundary index the caret sits on.
    function caretBoundaryIndex(sel) {
      if (!editorEl || !sel || sel.rangeCount === 0) return -1;
      const range = sel.getRangeAt(0);
      const children = Array.from(editorEl.childNodes);
      const countBefore = (child) => children.slice(0, children.indexOf(child)).filter(isFlowNode).length;
      const node = range.startContainer;
      if (node === editorEl) {
        return children.slice(0, range.startOffset).filter(isFlowNode).length;
      }
      let child = node;
      while (child && child.parentNode !== editorEl) child = child.parentNode;
      if (!child) return -1;
      if (child === node) {
        // An empty text run is only a caret holder, it never counts as a block.
        if (!isFlowNode(node)) return countBefore(child);
        const length = node.nodeValue.length;
        return countBefore(child) + (range.startOffset >= length ? 1 : 0);
      }
      return countBefore(child);
    }

    function flowNodeRect(node) {
      if (node.nodeType === 1) return node.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    }

    // Puts the caret on the boundary in front of nodes[boundary] (nodes.length means the
    // end of the row). Blink only types into an editable text run and paints a script
    // placed caret next to a non-editable chip past that chip, so the caret goes inside
    // a text node on the boundary and is then left to Blink to resolve.
    function placeCaretAtBoundary(boundary) {
      if (!editorEl) return false;
      const nodes = editorFlowNodes();
      const target = Math.max(0, Math.min(nodes.length, boundary));
      const before = target > 0 ? nodes[target - 1] : null;
      const after = target < nodes.length ? nodes[target] : null;
      let textNode = null;
      let offset = 0;
      if (after && after.nodeType === 3) {
        textNode = after;
        offset = 0;
      } else if (before && before.nodeType === 3) {
        textNode = before;
        offset = (before.nodeValue || '').length;
      } else {
        let cursor = before ? before.nextSibling : editorEl.firstChild;
        while (cursor && cursor !== after) {
          if (cursor.nodeType === 3) {
            textNode = cursor;
            break;
          }
          cursor = cursor.nextSibling;
        }
        if (!textNode) {
          // Empty text runs carry nothing, drop the leftovers of earlier placements.
          for (const child of Array.from(editorEl.childNodes)) {
            if (child.nodeType === 3 && (child.nodeValue || '').length === 0) child.remove();
          }
          textNode = document.createTextNode('');
          if (after) {
            editorEl.insertBefore(textNode, after);
          } else {
            editorEl.appendChild(textNode);
          }
        }
        offset = (textNode.nodeValue || '').length;
      }

      const sel = window.getSelection();
      if (!sel) return false;
      editorEl.focus();
      const range = document.createRange();
      range.setStart(textNode, offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      if (after && after.nodeType === 1) {
        const fallback = range.cloneRange();
        // One character step forward and back makes Blink compute the caret itself, so
        // it is painted on this boundary and text is typed there as well.
        sel.modify('move', 'forward', 'character');
        sel.modify('move', 'backward', 'character');
        // That round trip can overshoot by one block; walk back to the boundary.
        for (let guard = 0; guard <= nodes.length; guard += 1) {
          const current = caretBoundaryIndex(sel);
          if (current === target || current < 0) break;
          sel.modify('move', current < target ? 'forward' : 'backward', 'character');
        }
        // Blink may park the caret directly in the editor between two blocks, where it
        // is painted past the next chip and swallows Backspace. Only the text run on
        // the boundary is a position that really types.
        const landed = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
        const usable =
          Boolean(landed) &&
          landed.startContainer.nodeType === 3 &&
          caretBoundaryIndex(sel) === target;
        if (!usable) {
          sel.removeAllRanges();
          sel.addRange(fallback);
        }
      }
      saveSelection();
      return true;
    }

    // Chips are non-editable, so Chromium puts the caret at the end of the row (or
    // nowhere at all) when one of them is clicked; a click in the 2px gap in between
    // does the same. The boundary closest to the pointer is used instead: the left
    // half of a block puts the caret before it, the right half after it.
    function placeCaretAtClick(event) {
      if (!editorEl || event.button !== 0) return false;
      const nodes = editorFlowNodes();
      if (nodes.length === 0) return false;
      const rects = nodes.map(flowNodeRect);

      const x = event.clientX;
      // Inside editable text the native caret placement is already correct.
      if (nodes.some((node, i) => node.nodeType === 3 && x >= rects[i].left && x <= rects[i].right)) {
        return false;
      }

      // Boundary index: before nodes[boundary], nodes.length means after the last one.
      let boundary = nodes.length;
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i];
        if (x < rect.left) {
          boundary = i;
          break;
        }
        if (x <= rect.right) {
          boundary = x < (rect.left + rect.right) / 2 ? i : i + 1;
          break;
        }
      }

      return placeCaretAtBoundary(boundary);
    }

    function placeCaretAtEnd() {
      if (!editorEl) return;
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(editorEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      lastRange = range.cloneRange();
    }

    function attachChipContextMenu(chip) {
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const parent = chip.parentNode;
        const prevNode = chip.previousSibling;
        const nextNode = chip.nextSibling;
        const mergeTextBoundary =
          prevNode && nextNode && prevNode.nodeType === 3 && nextNode.nodeType === 3
            ? { node: prevNode, offset: prevNode.nodeValue.length }
            : null;
        const idx = Array.from(parent.childNodes).indexOf(chip);
        chip.remove();
        editorEl.normalize();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          if (mergeTextBoundary && mergeTextBoundary.node.parentNode === parent) {
            range.setStart(
              mergeTextBoundary.node,
              Math.min(mergeTextBoundary.node.nodeValue.length, mergeTextBoundary.offset),
            );
          } else {
            const safeIdx = Math.max(0, Math.min(parent.childNodes.length, idx));
            range.setStart(parent, safeIdx);
          }
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          lastRange = range.cloneRange();
        }
        updateStartsWithChip();
        syncTemplateAndPreview();
        hideAutocomplete();
      });
    }

    function createTagChip(tag) {
      const chip = document.createElement('span');
      chip.className = 'naming-chip naming-tag-chip';
      chip.contentEditable = 'false';
      chip.dataset.tagKey = tag.key;
      chip.textContent = tag.label;
      attachChipContextMenu(chip);
      return chip;
    }

    function createSymbolChip(rawValue) {
      const value = normalizeSymbolChar(rawValue);
      const isSpace = value === ' ';
      const chip = document.createElement('span');
      chip.className = `naming-chip naming-sym-chip${isSpace ? ' is-space' : ''}`;
      chip.contentEditable = 'false';
      chip.dataset.symValue = value;
      // The space chip keeps a non-breaking space inside: an empty non-editable chip
      // makes Blink move a caret placed right after it past the next block, so text
      // typed after a space chip used to land behind the following tag.
      chip.textContent = isSpace ? '\u00a0' : value;
      attachChipContextMenu(chip);
      return chip;
    }

    function renderSegmentNode(seg) {
      if (seg.type === 'tag') {
        const tag = tagByKey.get(seg.key);
        if (tag) return createTagChip(tag);
      }
      if (seg.type === 'sym') {
        return createSymbolChip(seg.value);
      }
      if (seg.value) {
        return document.createTextNode(seg.value);
      }
      return null;
    }

    function renderSegments(template) {
      if (!editorEl) return;
      editorEl.innerHTML = '';
      const segments = parseTemplateToSegments(template, availableTags);
      for (const seg of segments) {
        const node = renderSegmentNode(seg);
        if (node) editorEl.appendChild(node);
      }
      updateStartsWithChip();
      syncPreview();
    }

    function hideAutocomplete() {
      autocompleteEl.classList.add('hidden');
      autocompleteEl.innerHTML = '';
      matchedTags = [];
      selectedSuggestionIdx = 0;
      activeAutocomplete = null;
    }

    function positionAutocomplete(anchorRect) {
      if (!editorEl) return;
      const wrapRect = (wrapEl || editorEl).getBoundingClientRect();
      const popupWidth = autocompleteEl.offsetWidth || 240;
      const popupHeight = autocompleteEl.offsetHeight || 240;
      const rawLeft = anchorRect && anchorRect.width >= 0 && anchorRect.left > 0
        ? anchorRect.left
        : wrapRect.left;
      const maxLeft = Math.max(wrapRect.left, wrapRect.right - popupWidth);
      const clampedLeft = Math.max(wrapRect.left, Math.min(maxLeft, rawLeft));
      autocompleteEl.style.left = `${clampedLeft}px`;
      const belowTop = wrapRect.bottom + 6;
      const fitsBelow = belowTop + popupHeight <= window.innerHeight - 8;
      const top = fitsBelow ? belowTop : Math.max(8, wrapRect.top - popupHeight - 6);
      autocompleteEl.style.top = `${top}px`;
    }

    function replaceTextNodeWithParts(textNode, beforeStr, parts, afterStr) {
      if (!editorEl || !textNode || !textNode.parentNode) return null;
      const parent = textNode.parentNode;

      if (beforeStr) {
        parent.insertBefore(document.createTextNode(beforeStr), textNode);
      }

      let lastInserted = null;
      for (const part of parts) {
        const node = renderSegmentNode(part);
        if (node) {
          parent.insertBefore(node, textNode);
          lastInserted = node;
        }
      }

      if (afterStr) {
        parent.insertBefore(document.createTextNode(afterStr), textNode);
      }

      textNode.remove();

      if (lastInserted) {
        placeCaretAfter(lastInserted);
      }

      return lastInserted;
    }

    function replaceTextSliceWithChip(textNode, replaceStart, replaceEnd, tag, trailing = '') {
      if (!editorEl || !textNode || !textNode.parentNode || !tag) return;
      const val = textNode.nodeValue || '';
      const safeStart = Math.max(0, Math.min(val.length, replaceStart));
      const safeEnd = Math.max(safeStart, Math.min(val.length, replaceEnd));
      const beforeStr = val.slice(0, safeStart);
      const afterStr = val.slice(safeEnd);

      const parts = [{ type: 'tag', key: tag.key }];
      if (trailing) {
        parts.push(...splitTextAndSymbols(trailing));
      }

      replaceTextNodeWithParts(textNode, beforeStr, parts, afterStr);
      updateStartsWithChip();
      syncTemplateAndPreview();
      hideAutocomplete();
    }

    function convertSymbolsInTextBeforeCaret(textNode, offset) {
      const val = textNode.nodeValue || '';
      const before = val.slice(0, offset);
      const after = val.slice(offset);
      const normalizedBefore = before.replace(/\u00a0/g, ' ');
      if (![...normalizedBefore].some(isSymbolChar)) return false;

      const parts = splitTextAndSymbols(normalizedBefore);
      replaceTextNodeWithParts(textNode, '', parts, after);
      updateStartsWithChip();
      syncTemplateAndPreview();
      return true;
    }

    function applyAutocompleteTag(tag) {
      if (!activeAutocomplete || !tag) return;
      const { textNode, replaceStart, replaceEnd } = activeAutocomplete;
      replaceTextSliceWithChip(textNode, replaceStart, replaceEnd, tag, '');
      editorEl.focus();
    }

    function getCaretTextContext() {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
      const range = sel.getRangeAt(0);
      if (!editorEl.contains(range.startContainer)) return null;
      if (range.startContainer.nodeType === 3) {
        return {
          textNode: range.startContainer,
          offset: range.startOffset,
        };
      }
      // After replaceTextNodeWithParts inserts a trailing #text node, caret sits
      // in editorEl directly after that text node.
      if (range.startContainer === editorEl && range.startOffset > 0) {
        const prev = editorEl.childNodes[range.startOffset - 1];
        if (prev && prev.nodeType === 3) {
          return {
            textNode: prev,
            offset: prev.nodeValue.length,
          };
        }
      }
      return null;
    }

    function renderAutocomplete() {
      const ctx = getCaretTextContext();
      if (!ctx) {
        hideAutocomplete();
        return;
      }
      const { textNode, offset } = ctx;
      const val = textNode.nodeValue || '';
      const afterText = val.slice(offset);
      const token = extractAutocompleteToken(val, offset, availableTags, afterText);
      if (!token) {
        hideAutocomplete();
        return;
      }

      const suggestions = filterTagSuggestions(availableTags, token.query, token.allowEmpty);
      if (suggestions.length === 0) {
        hideAutocomplete();
        return;
      }

      activeAutocomplete = {
        textNode,
        replaceStart: token.replaceStart,
        replaceEnd: token.replaceEnd,
      };
      matchedTags = suggestions;
      if (selectedSuggestionIdx >= matchedTags.length) {
        selectedSuggestionIdx = 0;
      }

      autocompleteEl.innerHTML = '';
      matchedTags.forEach((tag, idx) => {
        const item = document.createElement('div');
        item.className = `folder-autocomplete-item${idx === selectedSuggestionIdx ? ' active' : ''}`;

        const badge = document.createElement('span');
        badge.className = 'folder-block-card is-tag folder-autocomplete-badge';
        badge.textContent = tag.label;

        const example = document.createElement('span');
        example.className = 'folder-autocomplete-example';
        example.textContent = tag.example || '';

        item.appendChild(badge);
        item.appendChild(example);

        item.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          applyAutocompleteTag(tag);
        });

        autocompleteEl.appendChild(item);
      });

      let anchorRect = null;
      try {
        const range = document.createRange();
        const safeStart = Math.max(0, Math.min(val.length, token.replaceStart));
        range.setStart(textNode, safeStart);
        range.collapse(true);
        anchorRect = range.getBoundingClientRect();
      } catch {
        anchorRect = null;
      }

      autocompleteEl.classList.remove('hidden');
      positionAutocomplete(anchorRect);

      const activeItem = autocompleteEl.querySelector('.folder-autocomplete-item.active');
      if (activeItem) {
        activeItem.scrollIntoView({ block: 'nearest' });
      }
    }

    function insertTagAtCaret(tagKey) {
      if (!editorEl) return;
      const tag = tagByKey.get(tagKey);
      if (!tag) return;

      editorEl.focus();
      const sel = window.getSelection();
      let range = null;

      if (sel && sel.rangeCount > 0 && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        range = sel.getRangeAt(0);
      } else if (lastRange && editorEl.contains(lastRange.commonAncestorContainer)) {
        range = lastRange.cloneRange();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } else {
        range = document.createRange();
        range.selectNodeContents(editorEl);
        range.collapse(false);
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }

      range.deleteContents();
      const chip = createTagChip(tag);
      range.insertNode(chip);
      placeCaretAfter(chip);
      updateStartsWithChip();
      syncTemplateAndPreview();
      hideAutocomplete();
    }

    function handleAdjacentChipDeletion(isBackward) {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
      const range = sel.getRangeAt(0);
      if (!editorEl.contains(range.startContainer)) return false;

      let candidate = null;
      const { startContainer, startOffset } = range;

      if (startContainer === editorEl) {
        const idx = isBackward ? startOffset - 1 : startOffset;
        candidate = editorEl.childNodes[idx] || null;
      } else if (startContainer.nodeType === 3) {
        if (isBackward && startOffset === 0) {
          candidate = startContainer.previousSibling;
        } else if (!isBackward && startOffset === startContainer.nodeValue.length) {
          candidate = startContainer.nextSibling;
        }
      }

      if (
        candidate &&
        candidate.nodeType === 1 &&
        candidate.classList.contains('naming-chip')
      ) {
        const parent = candidate.parentNode;
        const prevNode = candidate.previousSibling;
        const nextNode = candidate.nextSibling;
        const mergeTextBoundary =
          prevNode && nextNode && prevNode.nodeType === 3 && nextNode.nodeType === 3
            ? { node: prevNode, offset: prevNode.nodeValue.length }
            : null;
        const removeIdx = Array.from(parent.childNodes).indexOf(candidate);
        candidate.remove();
        editorEl.normalize();

        if (mergeTextBoundary && mergeTextBoundary.node.parentNode === parent) {
          const nextRange = document.createRange();
          nextRange.setStart(
            mergeTextBoundary.node,
            Math.min(mergeTextBoundary.node.nodeValue.length, mergeTextBoundary.offset),
          );
          nextRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextRange);
          lastRange = nextRange.cloneRange();
        } else {
          const safeIdx = Math.max(0, Math.min(parent.childNodes.length, removeIdx));
          const boundary = Array.from(parent.childNodes)
            .slice(0, safeIdx)
            .filter(isFlowNode)
            .length;
          placeCaretAtBoundary(boundary);
        }

        updateStartsWithChip();
        syncTemplateAndPreview();
        hideAutocomplete();
        return true;
      }

      return false;
    }

    function resetToDefault() {
      if (!editorEl) return;
      const next = resetTemplateToDefault();
      hideAutocomplete();
      renderSegments(next);
      editorEl.focus();
      placeCaretAtEnd();
    }

    const instance = {
      wrapEl,
      canAcceptTag: (key) => tagByKey.has(key),
      insertTagAtCaret,
      syncPreview,
      resetTemplate: resetToDefault,
    };

    if (editorEl) {
      renderSegments(getTemplate());

      editorEl.addEventListener('focus', () => {
        setActiveBuilder(instance);
      });

      editorEl.addEventListener('input', () => {
        flattenUnexpectedNodes();

        const ctx = getCaretTextContext();
        if (ctx) {
          const before = (ctx.textNode.nodeValue || '').slice(0, ctx.offset);
          const autoMatch = findAutoConvertMatch(before, availableTags, { allowAmbiguous: false });
          if (autoMatch) {
            replaceTextSliceWithChip(
              ctx.textNode,
              autoMatch.replaceStart,
              autoMatch.replaceEnd,
              autoMatch.tag,
              autoMatch.trailing,
            );
            return;
          }

          if (!isMultiWordTagPrefix(before, availableTags)) {
            if (convertSymbolsInTextBeforeCaret(ctx.textNode, ctx.offset)) {
              renderAutocomplete();
              return;
            }
          }

          renderAutocomplete();
        } else {
          hideAutocomplete();
        }

        updateStartsWithChip();
        syncTemplateAndPreview();
        saveSelection();
      });

      const updateActiveSuggestion = () => {
        const items = autocompleteEl.querySelectorAll('.folder-autocomplete-item');
        items.forEach((item, idx) => {
          item.classList.toggle('active', idx === selectedSuggestionIdx);
          if (idx === selectedSuggestionIdx) {
            item.scrollIntoView?.({ block: 'nearest' });
          }
        });
      };

      editorEl.addEventListener('keydown', (e) => {
        if (!autocompleteEl.classList.contains('hidden') && matchedTags.length > 0) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            selectedSuggestionIdx = (selectedSuggestionIdx + 1) % matchedTags.length;
            updateActiveSuggestion();
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            selectedSuggestionIdx = (selectedSuggestionIdx - 1 + matchedTags.length) % matchedTags.length;
            updateActiveSuggestion();
            return;
          }
          if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            const chosen = matchedTags[selectedSuggestionIdx] || matchedTags[0];
            if (chosen) {
              applyAutocompleteTag(chosen);
            }
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            hideAutocomplete();
            return;
          }
        }

        if (e.key === 'Enter') {
          e.preventDefault();
          return;
        }

        if (e.key === 'Backspace' && handleAdjacentChipDeletion(true)) {
          e.preventDefault();
          return;
        }

        if (e.key === 'Delete' && handleAdjacentChipDeletion(false)) {
          e.preventDefault();
        }
      });

      editorEl.addEventListener('paste', (e) => {
        e.preventDefault();
        const raw = (e.clipboardData?.getData('text/plain') || '').replace(/[\r\n]+/g, '');
        if (!raw) return;

        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        if (!editorEl.contains(range.commonAncestorContainer)) return;

        range.deleteContents();
        const segments = parseTemplateToSegments(raw, availableTags);
        const frag = document.createDocumentFragment();
        let lastNode = null;
        for (const seg of segments) {
          const node = renderSegmentNode(seg);
          if (node) {
            lastNode = node;
            frag.appendChild(node);
          }
        }
        range.insertNode(frag);
        if (lastNode) {
          placeCaretAfter(lastNode);
        }
        updateStartsWithChip();
        syncTemplateAndPreview();
        hideAutocomplete();
      });

      editorEl.addEventListener('copy', (e) => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        if (!editorEl.contains(range.commonAncestorContainer)) return;
        const text = serializeNodeTree(range.cloneContents());
        e.clipboardData?.setData('text/plain', text);
        e.preventDefault();
      });

      editorEl.addEventListener('cut', (e) => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        if (!editorEl.contains(range.commonAncestorContainer)) return;
        const text = serializeNodeTree(range.cloneContents());
        e.clipboardData?.setData('text/plain', text);
        range.deleteContents();
        e.preventDefault();
        editorEl.normalize();
        updateStartsWithChip();
        syncTemplateAndPreview();
        hideAutocomplete();
      });

      editorEl.addEventListener('mousedown', (e) => {
        if (placeCaretAtClick(e)) {
          e.preventDefault();
        }
      });

      editorEl.addEventListener('mouseup', () => {
        saveSelection();
        if (!autocompleteEl.classList.contains('hidden')) {
          const ctx = getCaretTextContext();
          if (!ctx || !extractAutocompleteToken(ctx.textNode.nodeValue || '', ctx.offset, availableTags)) {
            hideAutocomplete();
          }
        }
      });

      editorEl.addEventListener('keyup', (e) => {
        saveSelection();
        if (
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'Enter' ||
          e.key === 'Tab' ||
          e.key === 'Escape'
        ) {
          return;
        }
        if (
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'Home' ||
          e.key === 'End'
        ) {
          const ctx = getCaretTextContext();
          if (!ctx || !extractAutocompleteToken(ctx.textNode.nodeValue || '', ctx.offset, availableTags)) {
            hideAutocomplete();
          }
        }
      });

      editorEl.addEventListener('blur', () => {
        // 1. Convert trailing ambiguous exact tag names (e.g. "album" or "explicit").
        let converted = false;
        for (const textNode of Array.from(editorEl.childNodes).filter((n) => n.nodeType === 3)) {
          const val = textNode.nodeValue || '';
          const match = findAutoConvertMatch(val, availableTags, { allowAmbiguous: true });
          if (match) {
            const beforeStr = val.slice(0, match.replaceStart);
            const afterStr = val.slice(match.replaceEnd);
            const parent = textNode.parentNode;
            if (beforeStr) {
              for (const part of splitTextAndSymbols(beforeStr)) {
                const node = renderSegmentNode(part);
                if (node) parent.insertBefore(node, textNode);
              }
            }
            parent.insertBefore(createTagChip(match.tag), textNode);
            if (match.trailing) {
              for (const part of splitTextAndSymbols(match.trailing)) {
                const node = renderSegmentNode(part);
                if (node) parent.insertBefore(node, textNode);
              }
            }
            if (afterStr) {
              for (const part of splitTextAndSymbols(afterStr)) {
                const node = renderSegmentNode(part);
                if (node) parent.insertBefore(node, textNode);
              }
            }
            textNode.remove();
            converted = true;
          }
        }

        // 2. Convert any remaining symbols (including spaces) in leftover text nodes.
        for (const textNode of Array.from(editorEl.childNodes).filter((n) => n.nodeType === 3)) {
          const val = textNode.nodeValue || '';
          if ([...val.replace(/\u00a0/g, ' ')].some(isSymbolChar)) {
            const parent = textNode.parentNode;
            for (const part of splitTextAndSymbols(val)) {
              const node = renderSegmentNode(part);
              if (node) parent.insertBefore(node, textNode);
            }
            textNode.remove();
            converted = true;
          }
        }

        if (converted) {
          updateStartsWithChip();
          syncTemplateAndPreview();
        }
        // Focus left the row, so drop the active target highlight instead of leaving it stuck.
        setActiveBuilder(null);
        saveSelection();
        setTimeout(() => {
          if (document.activeElement !== editorEl) {
            hideAutocomplete();
          }
        }, 120);
      });
    }

    if (wrapEl) {
      wrapEl.addEventListener('pointerdown', (e) => {
        if (e.target instanceof Element && e.target.closest?.('button') || e.target === editorEl || editorEl?.contains?.(e.target instanceof Node ? e.target : null)) {
          return;
        }
        e.preventDefault();
        editorEl?.focus();
        placeCaretAtEnd();
      });
    }

    window.addEventListener('resize', hideAutocomplete);
    window.addEventListener(
      'scroll',
      (e) => {
        if (autocompleteEl.classList.contains('hidden')) return;
        if (e.target && autocompleteEl.contains(e.target)) return;
        hideAutocomplete();
      },
      true,
    );

    allBuilders.push(instance);
    syncPreview();

    if (resetButtonEl) {
      resetButtonEl.addEventListener('click', resetToDefault);
    }

    return instance;
  }

  const folderBuilder = setupTemplateEditor(folderConfig);
  const trackBuilder = setupTemplateEditor(trackConfig);

  if (sharedTagsGridEl) {
    sharedTagsGridEl.innerHTML = '';

    const sortedTags = [...AVAILABLE_TRACK_TAGS].sort((a, b) =>
      a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }),
    );

    const listEl = document.createElement('div');
    listEl.className = 'folder-tag-list';
    listEl.style.setProperty('--tag-list-rows', String(Math.ceil(sortedTags.length / 2)));

    for (const tag of sortedTags) {
      const item = document.createElement('div');
      item.className = 'folder-tag-list-item';
      item.dataset.tagKey = tag.key;

      const badge = document.createElement('span');
      badge.className = 'folder-tag-list-badge';
      badge.textContent = tag.label;

      const desc = document.createElement('span');
      desc.className = 'folder-tag-list-desc';
      desc.textContent = tag.description || '';

      const example = document.createElement('span');
      example.className = 'folder-tag-list-example';
      example.textContent = tag.example || '';

      item.appendChild(badge);
      item.appendChild(desc);
      item.appendChild(example);

      listEl.appendChild(item);
    }

    sharedTagsGridEl.appendChild(listEl);
  }

  return { folderBuilder, trackBuilder };
}
