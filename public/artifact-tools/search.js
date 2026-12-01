export function searchCatalog(catalog, query, group = '') {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.filter(entry => {
    if (group && entry.group !== group) return false;
    const text = [entry.id, entry.title, entry.group, entry.description, entry.format].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
}
