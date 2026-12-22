// A guard is an empty-state protection, never a selectable provider node.
for (const group of Object.values(t)) {
  const guard = 'Policy Studio · 阻断';
  if (group.all?.includes(guard)) group.all = group.all.filter(n => n !== guard);
}
