import type { QueryClient } from '@tanstack/react-query';

import {
  createRootRouteWithContext,
  HeadContent,
  Link,
  Outlet,
  ScriptOnce,
  Scripts,
  useRouterState,
} from '@tanstack/react-router';
import { Loader2, TerminalSquare } from 'lucide-react';

import { AppShell } from '#/components/app-shell';
import { Button } from '#/components/ui/button';
import { authClient } from '#/lib/auth-client';

import appCss from '../styles.css?url';

interface MyRouterContext {
  queryClient: QueryClient;
}

const THEME_INIT_SCRIPT =
  "(function(){try{var stored=null;try{stored=window.localStorage.getItem('theme')}catch(e){}var mode=(stored==='light'||stored==='dark'||stored==='auto')?stored:'dark';var prefersDark=window.matchMedia('(prefers-color-scheme: dark)').matches;var resolved=mode==='auto'?(prefersDark?'dark':'light'):mode;var root=document.documentElement;root.classList.remove('light','dark');root.classList.add(resolved);root.style.colorScheme=resolved;}catch(e){}})();";

export const Route = createRootRouteWithContext<MyRouterContext>()({
  component: RootLayout,
  head: () => ({
    links: [
      {
        href: 'https://fonts.googleapis.com',
        rel: 'preconnect',
      },
      {
        crossOrigin: 'anonymous',
        href: 'https://fonts.gstatic.com',
        rel: 'preconnect',
      },
      {
        href: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap',
        rel: 'stylesheet',
      },
      {
        href: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%228%22 fill=%22%234f46e5%22/%3E%3Cpath d=%22M9 11l5 5-5 5M16 21h7%22 stroke=%22white%22 stroke-width=%222.5%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22 fill=%22none%22/%3E%3C/svg%3E',
        rel: 'icon',
      },
      {
        href: appCss,
        rel: 'stylesheet',
      },
    ],
    meta: [
      { charSet: 'utf8' },
      { content: 'width=device-width, initial-scale=1', name: 'viewport' },
      { title: 'Umbra CI' },
    ],
  }),
  shellComponent: RootDocument,
});

function RootLayout() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });

  const { data: session, isPending } = authClient.useSession();

  if (pathname === '/login') {
    return <Outlet />;
  }

  if (isPending) {
    return (
      <div className="bg-ambient-glow flex min-h-screen items-center justify-center bg-background text-muted-foreground">
        <div className="flex items-center gap-2.5 rounded-full border border-border/80 bg-card/80 px-4 py-2 text-sm shadow-sm backdrop-blur">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          <span>Loading Umbra CI...</span>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="bg-ambient-glow bg-dot-grid flex min-h-screen flex-col items-center justify-center bg-background px-4 text-center">
        <div className="w-full max-w-md rounded-2xl border border-border/80 bg-card/90 p-8 shadow-2xl shadow-black/25 backdrop-blur-xl">
          <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-indigo-500 text-primary-foreground shadow-lg shadow-primary/30">
            <TerminalSquare className="h-6 w-6" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Umbra CI</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Multi-tenant distributed CI with per-job DinD isolation, live log
            streaming, and fine-grained organization RBAC.
          </p>
          <Button asChild size="lg" className="mt-6 w-full shadow-md shadow-primary/20">
            <Link to="/login">Sign in to workspace</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <AppShell session={session}>
      <Outlet />
    </AppShell>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <ScriptOnce>{THEME_INIT_SCRIPT}</ScriptOnce>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground antialiased">
        {children}
        <Scripts />
      </body>
    </html>
  );
}
