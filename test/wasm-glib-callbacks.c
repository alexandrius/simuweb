/* Verify callback arity under WebAssembly's checked indirect calls. */
#include <glib.h>
#include <assert.h>

static int destroyed;
static void destroy_one(gpointer value) { destroyed++; }
static gint compare_value(gconstpointer a, gconstpointer b)
{
    int left = *(const int *)a, right = *(const int *)b;
    return (left > right) - (left < right);
}
static gint compare_key(gconstpointer a, gconstpointer b)
{
    guint left = GPOINTER_TO_UINT(a), right = GPOINTER_TO_UINT(b);
    return (left > right) - (left < right);
}
static gint compare_pointer(gconstpointer a, gconstpointer b)
{
    return compare_value(*(gpointer const *)a, *(gpointer const *)b);
}
int main(void)
{
    GList *list = g_list_append(NULL, GUINT_TO_POINTER(1));
    GSList *slist = g_slist_append(NULL, GUINT_TO_POINTER(2));
    g_list_free_full(list, destroy_one);
    g_slist_free_full(slist, destroy_one);
    assert(destroyed == 2);
    list = g_list_append(NULL, GUINT_TO_POINTER(3));
    list = g_list_append(list, GUINT_TO_POINTER(1));
    list = g_list_append(list, GUINT_TO_POINTER(2));
    list = g_list_sort(list, compare_key);
    assert(GPOINTER_TO_UINT(list->data) == 1);
    assert(GPOINTER_TO_UINT(list->next->next->data) == 3);
    g_list_free(list);
    slist = g_slist_append(NULL, GUINT_TO_POINTER(3));
    slist = g_slist_append(slist, GUINT_TO_POINTER(1));
    slist = g_slist_sort(slist, compare_key);
    assert(GPOINTER_TO_UINT(slist->data) == 1);
    g_slist_free(slist);
    list = g_list_insert_sorted(NULL, GUINT_TO_POINTER(3), compare_key);
    list = g_list_insert_sorted(list, GUINT_TO_POINTER(1), compare_key);
    assert(GPOINTER_TO_UINT(list->data) == 1);
    g_list_free(list);
    slist = g_slist_insert_sorted(NULL, GUINT_TO_POINTER(3), compare_key);
    slist = g_slist_insert_sorted(slist, GUINT_TO_POINTER(1), compare_key);
    assert(GPOINTER_TO_UINT(slist->data) == 1);
    g_slist_free(slist);
    int values[] = {3, 1, 2};
    GArray *array = g_array_new(FALSE, FALSE, sizeof(int));
    g_array_append_vals(array, values, 3);
    g_array_sort(array, compare_value);
    for (int i = 0; i < 3; i++) assert(g_array_index(array, int, i) == i + 1);
    g_array_free(array, TRUE);
    GPtrArray *pointers = g_ptr_array_new();
    for (int i = 0; i < 3; i++) g_ptr_array_add(pointers, &values[i]);
    g_ptr_array_sort(pointers, compare_pointer);
    for (int i = 0; i < 3; i++) assert(*(int *)g_ptr_array_index(pointers, i) == i + 1);
    g_ptr_array_free(pointers, TRUE);
    GTree *tree = g_tree_new(compare_key);
    g_tree_insert(tree, GUINT_TO_POINTER(2), GUINT_TO_POINTER(20));
    g_tree_insert(tree, GUINT_TO_POINTER(1), GUINT_TO_POINTER(10));
    assert(GPOINTER_TO_UINT(g_tree_lookup(tree, GUINT_TO_POINTER(1))) == 10);
    g_tree_destroy(tree);
    g_print("WASM GLib callbacks passed\n");
    return 0;
}
