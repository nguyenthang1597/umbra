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
        href: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E',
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
      <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Loading Umbra...
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 text-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <TerminalSquare className="h-6 w-6" />
        </div>
        <h1 className="text-xl font-semibold">Umbra CI</h1>
        <p className="mt-1 max-w-sm text-sm text-muted-foreground">
          Sign in to view your organization&apos;s projects, pipelines, live
          logs, runners, and secrets.
        </p>
        <Button asChild className="mt-5">
          <Link to="/login">Sign in</Link>
        </Button>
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
