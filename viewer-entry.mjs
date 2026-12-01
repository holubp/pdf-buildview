/** Report a viewer module loading failure through the startup status. */
import('./viewer.mjs').catch(error => {
  document.getElementById('startupStatus').textContent =
    'Viewer module could not load: ' + error.message;
});
