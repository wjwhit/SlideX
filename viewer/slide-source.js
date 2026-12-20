/* Small source operations shared by the slide strip and its tests. */
(function (root) {
'use strict';
function unique(base, used) {
  let label = base, n = 2;
  while (used.has(label)) label = base + '-' + n++;
  used.add(label);
  return label;
}
function blank(labels) {
  const label = unique('blank-slide', new Set(labels.filter(Boolean)));
  return [`\\begin{frame}[label=${label},plain]`, '', '\\end{frame}'];
}
function duplicate(lines, headerLine, frameLabel, labels, source) {
  const copy = [...lines];
  if (frameLabel) {
    const label = unique(frameLabel + '-copy', new Set(labels.filter(Boolean)));
    const escaped = frameLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    copy[headerLine] = copy[headerLine].replace(new RegExp('(label\\s*=\\s*)' + escaped + '(?![\\w.-])'), '$1' + label);
  }
  // Object names are local to a TikZ picture; the editor's picture IDs are
  // document-wide. Give copies new IDs so both drawings remain editable.
  const used = new Set([...source.matchAll(/^% slidex-tikz:begin ([\w-]+)/gm)].map(m => m[1]));
  const ids = new Map();
  return copy.join('\n').replace(/^(% slidex-tikz:(?:begin|end) )([\w-]+)/gm, (whole, prefix, id) => {
    if (!ids.has(id)) ids.set(id, unique(id + '-copy', used));
    return prefix + ids.get(id);
  }).split('\n');
}
const api = { blank, duplicate };
if (typeof module !== 'undefined') module.exports = api;
else root.SlideXSlideSource = api;
})(typeof window !== 'undefined' ? window : globalThis);
