// Runs before first paint so the saved theme never flashes.
try {
  const saved = localStorage.getItem('shoal.theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {
  // Storage can be unavailable (private mode); the system theme is used.
}
