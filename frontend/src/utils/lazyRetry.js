import React from 'react';

/**
 * Wraps React.lazy() with automatic retry and page reload on chunk load failure.
 * This completely prevents blank white screens when a new version of the app is deployed.
 */
export function lazyRetry(componentImport, retriesLeft = 2, interval = 1000) {
  const loadWithRetry = (remaining) =>
    componentImport()
      .then((component) => {
        sessionStorage.removeItem('chunk_reload_retry');
        return component;
      })
      .catch((error) => {
        if (remaining > 0) {
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              loadWithRetry(remaining - 1).then(resolve, reject);
            }, interval);
          });
        }

        const msg = error?.message || String(error || '');
        const isChunkError =
          msg.includes('Failed to fetch dynamically imported module') ||
          msg.includes('error loading dynamically imported module') ||
          msg.includes('Importing a module script failed') ||
          msg.includes('error loading chunk');

        if (isChunkError) {
          const lastReload = sessionStorage.getItem('chunk_reload_retry');
          const now = Date.now();
          if (!lastReload || now - parseInt(lastReload, 10) > 15000) {
            sessionStorage.setItem('chunk_reload_retry', String(now));
            console.warn('[Vite] Stale dynamic chunk detected after deployment. Auto-reloading latest app version...');
            window.location.reload();
            return new Promise(() => {});
          }
        }

        throw error;
      });

  return React.lazy(() => loadWithRetry(retriesLeft));
}

export default lazyRetry;
