#!/usr/bin/env python3
"""Remove callback arity casts in the local GLib dependency for wasm32."""
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'port/wasm-src/glib/glib'

def replace(path, before, after, count=1):
    text = path.read_text()
    if text.count(after) == count:
        return
    if text.count(before) != count:
        raise RuntimeError(f'Unexpected GLib source at {path.name}')
    path.write_text(text.replace(before, after))

for name, prefix, typ in [('glist.c', 'g_list', 'GList'), ('gslist.c', 'g_slist', 'GSList')]:
    replace(root / name,
            f'  {prefix}_foreach (list, (GFunc) free_func, NULL);',
            f'  /* Keep the one-argument destructor ABI on WebAssembly. */\n'
            f'  for ({typ} *item = list; item != NULL; item = item->next)\n'
            f'    free_func (item->data);')

adapter = '''static gint
wasm_compare_without_data (gconstpointer a, gconstpointer b, gpointer data)
{
  return ((GCompareFunc) data) (a, b);
}

'''
for name, prefix, typ in [('glist.c', 'g_list', 'GList'), ('gslist.c', 'g_slist', 'GSList')]:
    marker = f'{typ}{" *" if typ == "GList" else "*"}\n{prefix}_insert_sorted ('
    replace(root / name, marker, adapter + marker)
    replace(root / name,
            f'  return {prefix}_insert_sorted_real (list, data, (GFunc) func, NULL);',
            f'  return {prefix}_insert_sorted_real (list, data, (GFunc) wasm_compare_without_data, (gpointer) func);')
    replace(root / name,
            f'  return {prefix}_sort_real (list, (GFunc) compare_func, NULL);',
            f'  return {prefix}_sort_real (list, (GFunc) wasm_compare_without_data, (gpointer) compare_func);')
replace(root / 'garray.c', 'void\ng_array_sort (', adapter + 'void\ng_array_sort (')
replace(root / 'garray.c',
        '                       (GCompareDataFunc)compare_func,\n                       NULL);',
        '                       wasm_compare_without_data,\n                       (gpointer) compare_func);', 2)
replace(root / 'gtree.c', 'GTree *\ng_tree_new (', adapter + 'GTree *\ng_tree_new (')
replace(root / 'gtree.c',
        '  return g_tree_new_full ((GCompareDataFunc) key_compare_func, NULL,',
        '  return g_tree_new_full (wasm_compare_without_data, (gpointer) key_compare_func,')
