/* Orangutan Conservation Dashboard — phone menu, included on every page.
 *
 * Adds the "Menu" button that opens the header links on narrow screens; CSS
 * decides when it shows. Without JavaScript the links simply wrap instead.
 * Loaded right after the header so the page doesn't jump while loading.
 */
(function () {
  const header = document.querySelector(".site-header");
  const nav = header.querySelector("nav.tabs");
  nav.id = "site-nav";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "nav-toggle";
  button.innerHTML = '<span aria-hidden="true">☰</span> Menu';
  button.setAttribute("aria-controls", nav.id);
  nav.before(button);
  nav.classList.add("collapsible");

  function setOpen(open) {
    nav.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
  }
  setOpen(false);

  button.addEventListener("click", () => setOpen(!nav.classList.contains("open")));
  header.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !nav.classList.contains("open")) return;
    setOpen(false);
    button.focus();
  });
  // Close when the visitor clicks or tabs away from the header.
  document.addEventListener("click", (e) => { if (!header.contains(e.target)) setOpen(false); });
  // The timeout lets focus settle first: moving into the Subscribe page's
  // embedded form reports no target on the event itself.
  header.addEventListener("focusout", () => setTimeout(() => {
    const el = document.activeElement;
    if (el !== document.body && !header.contains(el)) setOpen(false);
  }));
})();
