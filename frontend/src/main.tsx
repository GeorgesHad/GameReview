import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { applicationEnabled } from './application/config';
import { videoLabEnabled } from './video-poc/config';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Application mount point is missing.');
const path = window.location.pathname.replace(/\/$/, '');
if (!path) window.location.replace('/app');
if (path === '/app/directory') window.location.replace('/app/members');
const appPath = /^\/app(?:\/(?:password|members|directory|categories|studio|matches\/[^/]+))?$/.test(path);
const Application = applicationEnabled && appPath ? lazy(() => import('./application/Application')) : null;
const VideoLab = videoLabEnabled && path === '/video-poc'
  ? lazy(() => import('./video-poc/VideoLab')) : null;

createRoot(root).render(
  <StrictMode>
    <Suspense fallback={<p className="p-8" role="status">Loading…</p>}>
      {Application ? <Application /> : VideoLab ? <VideoLab /> : appPath ? (
        <main className="mx-auto max-w-lg space-y-4 p-8"><h1 className="text-xl font-semibold">Team sign-in is unavailable</h1></main>
      ) : path && (
        <main className="mx-auto max-w-lg space-y-4 p-8"><h1 className="text-xl font-semibold">Page not found</h1><a className="lab-link" href="/app">Open team app</a></main>
      )}
    </Suspense>
  </StrictMode>,
);
