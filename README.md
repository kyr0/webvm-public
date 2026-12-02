# WebVM on the web

These are WebVM's pages for a static host: GitHub Pages serves them at https://kyr0.github.io/webvm-public/. Publish the folder's files as they are, `.nojekyll` included, at the root of the site.

## What the page needs on the user's computer

The page runs the machines in the browser. For the Internet, it connects to the WebVM server on the user's computer at http://127.0.0.1:18760, the server that the distribution's `start.cmd`, `start.command` or `start.sh` starts. That server lets this page's origin use its relay. The user starts WebVM's download first, then opens the page. When Chrome asks whether the page may reach apps and services on this device, the user allows it. The network icon in the tray shows whether the connection works.

The host sends no headers of its own, so `isolation.js` installs `isolation-worker.js` on the first visit and loads the page once more. The worker adds the cross-origin isolation headers that the sound and the threaded emulator need.

Publish this folder as `make dist-web` writes it, never a copy of the build folder `assets/www`. That folder's `index.html` starts the desktop without `isolation.js`, so the page stays without cross-origin isolation and no machine starts: on 2026-12-02 such a copy stopped every machine with "DataCloneError: SharedArrayBuffer transfer requires self.crossOriginIsolated".

## What stays on the computer's own page

The shared folder, the merged disk images, the guests' disk images and the Download Manager's server fetches answer only the page that the computer's server serves at http://127.0.0.1:18760/. On this page, machines start from image files picked on the computer.
