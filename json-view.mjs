import { prettyValue } from './panel-utils.mjs';

export function renderJson(container, value, { document, mode = 'tree', emptyMessage = 'Нет данных' }) {
  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  container.replaceChildren();
  if (value === null || value === undefined || value === '') {
    container.append(node('pre', 'json-view', emptyMessage));
    return;
  }
  if (mode === 'text' || typeof value !== 'object') {
    container.append(node('pre', 'json-view', prettyValue(value)));
    return;
  }
  let remaining = 1000;
  function branch(key, item, depth) {
    if (--remaining < 0 || depth > 20) return node('div', 'json-limit', 'Лимит дерева. Полный JSON доступен в режиме «Текст».');
    if (item === null || typeof item !== 'object') {
      const text = `${key}: ${JSON.stringify(item)}`;
      return node('div', 'json-leaf', text.length > 2000 ? `${text.slice(0, 2000)}… (режим «Текст»)` : text);
    }
    const details = node('details', 'json-branch');
    const entries = Object.entries(item);
    const summary = node('summary', '', `${key} ${Array.isArray(item) ? `[${entries.length}]` : `{${entries.length}}`}`);
    details.append(summary);
    let rendered = false;
    const expand = () => {
      if (!details.open || rendered) return;
      rendered = true;
      const children = node('div', 'json-children');
      for (const [childKey, child] of entries.slice(0, 100)) {
        children.append(branch(childKey, child, depth + 1));
        if (remaining <= 0) break;
      }
      if (entries.length > 100 || remaining <= 0) children.append(node('div', 'json-limit', 'Часть дерева скрыта. Полный JSON доступен в режиме «Текст».'));
      details.append(children);
    };
    details.addEventListener('toggle', expand);
    if (depth === 0) { details.open = true; expand(); }
    return details;
  }
  const tree = node('div', 'json-tree');
  tree.append(branch(Array.isArray(value) ? 'Массив' : 'Объект', value, 0));
  container.append(tree);
}
