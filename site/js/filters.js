/* Orangutan Conservation Dashboard — "Filters" button on phones.
 *
 * Opens and closes the filter panel on the list pages. CSS shows the button,
 * and starts the panel closed, on narrow screens only.
 */
document.querySelectorAll(".filter-toggle").forEach((button) => {
  button.addEventListener("click", () => {
    const open = button.closest(".filters").classList.toggle("open");
    button.setAttribute("aria-expanded", String(open));
  });
});
