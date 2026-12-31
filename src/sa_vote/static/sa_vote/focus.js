let baseDocumentTitle = null;

/**
 * Finds the active screen's primary heading, querying
 * `.auth-current-step h1[tabindex="-1"]` before falling back to any
 * `h1[tabindex="-1"]` so multi-step views like `AuthView` target the visible
 * step rather than an earlier hidden step in DOM order.
 */
function findScreenHeading(container) {
  return (
    container?.querySelector('.auth-current-step h1[tabindex="-1"]') ||
    container?.querySelector('h1[tabindex="-1"]')
  );
}

/**
 * Updates `document.title` to prefix the active screen's primary heading onto
 * the base page title (e.g., `"Verify your email to vote… | Ideas in Action"`).
 */
export function updateDocumentTitle(container) {
  const heading = findScreenHeading(container);
  if (!heading) return;

  const headingText = heading.textContent.replace(/\s+/g, ' ').trim();
  if (!headingText) return;

  if (baseDocumentTitle === null) {
    baseDocumentTitle = document.title;
  }
  document.title = baseDocumentTitle
    ? `${headingText} | ${baseDocumentTitle}`
    : headingText;
}

/**
 * Moves keyboard and screen reader focus to the active screen's primary heading
 * after a client-side view or step transition. Deferring `.focus()` by one
 * animation frame prevents Android Chrome / TalkBack from dropping focus right
 * after DOM insertion or `display: none` toggling.
 */
export function focusScreenHeading(container) {
  const heading = findScreenHeading(container);
  if (!heading) return;

  requestAnimationFrame(() => {
    heading.focus();
  });
}
