import { useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  ExternalLink,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { api, type InstallationRepository } from '#/lib/api';

import { Input } from './ui/input';

interface RepoComboboxProps {
  activeOrgId: string;
  configureUrl?: string | null;
  connectedRepoUrls: Set<string>;
  id?: string;
  installationId: string;
  onChange: (fullName: string) => void;
  onSelectRepo: (repo: InstallationRepository) => void;
  value: string;
}

const normalizeRepoSlug = (repoUrl: string): string =>
  repoUrl
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/\.git$/i, '')
    .toLowerCase();

export function RepoCombobox({
  activeOrgId,
  configureUrl,
  connectedRepoUrls,
  id = 'project-repo',
  installationId,
  onChange,
  onSelectRepo,
  value,
}: RepoComboboxProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);

  const reposQuery = useQuery({
    enabled: Boolean(installationId),
    queryFn: () => api.listInstallationRepositories(installationId),
    queryKey: ['github-installation-repos', activeOrgId, installationId],
    staleTime: 30_000,
  });

  const connectedSlugs = useMemo(() => {
    const slugs = new Set<string>();
    for (const url of connectedRepoUrls) {
      slugs.add(normalizeRepoSlug(url));
    }
    return slugs;
  }, [connectedRepoUrls]);

  const filtered = useMemo(() => {
    const repos = reposQuery.data ?? [];
    const needle = value.trim().toLowerCase();
    if (!needle) {
      return repos;
    }
    return repos.filter(
      (repo) =>
        repo.fullName.toLowerCase().includes(needle) ||
        repo.name.toLowerCase().includes(needle),
    );
  }, [reposQuery.data, value]);

  useEffect(() => {
    setActiveIndex(0);
  }, [installationId, value]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const choose = (repo: InstallationRepository) => {
    onChange(repo.fullName);
    onSelectRepo(repo);
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      setOpen(true);
      return;
    }
    if (!open) {
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx) =>
        filtered.length > 0 ? (idx + 1) % filtered.length : 0,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((idx) =>
        filtered.length > 0
          ? (idx - 1 + filtered.length) % filtered.length
          : 0,
      );
    } else if (event.key === 'Enter' && filtered[activeIndex]) {
      event.preventDefault();
      choose(filtered[activeIndex]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <Input
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          autoComplete="off"
          value={value}
          disabled={!installationId}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            installationId
              ? 'Search or type owner/repo...'
              : 'Select an installation first'
          }
          className="pr-9 font-mono"
          required
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={!installationId}
          aria-label="Toggle repository list"
          onClick={() => setOpen((prev) => !prev)}
          className="absolute inset-y-0 right-0 flex items-center px-2.5 text-muted-foreground hover:text-foreground disabled:opacity-40"
        >
          {reposQuery.isFetching ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </button>
      </div>

      {open && installationId ? (
        <div className="absolute z-50 mt-1.5 w-full overflow-hidden rounded-lg border border-border bg-popover shadow-xl shadow-black/25">
          <div className="max-h-60 overflow-auto py-1">
            {reposQuery.isLoading ? (
              <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading repositories from GitHub...
              </div>
            ) : null}

            {reposQuery.isError ? (
              <div className="px-3 py-2.5 text-xs text-destructive">
                {reposQuery.error instanceof Error
                  ? reposQuery.error.message
                  : 'Could not load repositories. You can still type owner/repo manually.'}
              </div>
            ) : null}

            {!reposQuery.isLoading &&
            !reposQuery.isError &&
            filtered.length === 0 ? (
              <div className="px-3 py-3 text-xs text-muted-foreground">
                {(reposQuery.data?.length ?? 0) === 0
                  ? 'No repositories granted to this installation.'
                  : 'No matching repositories found.'}
              </div>
            ) : null}

            {filtered.map((repo, idx) => {
              const isSelected = repo.fullName === value;
              const isActive = idx === activeIndex;
              const isConnected = connectedSlugs.has(
                repo.fullName.toLowerCase(),
              );
              return (
                <button
                  key={repo.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(repo);
                  }}
                  className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition ${
                    isActive ? 'bg-accent text-accent-foreground' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {repo.isPrivate ? (
                        <Lock className="h-3 w-3 shrink-0 text-amber-400" />
                      ) : (
                        <Globe className="h-3 w-3 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate font-mono font-medium">
                        {repo.fullName}
                      </span>
                      {repo.archived ? (
                        <span className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                          archived
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 pl-4.5 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-mono">
                        <GitBranch className="h-2.5 w-2.5" />
                        {repo.defaultBranch}
                      </span>
                      {isConnected ? (
                        <span className="text-emerald-400">
                          Already connected
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {isSelected ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-border/80 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
            <button
              type="button"
              onMouseDown={(event) => {
                event.preventDefault();
                reposQuery.refetch().catch(() => null);
              }}
              className="inline-flex items-center gap-1 transition hover:text-foreground"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh
            </button>
            {configureUrl ? (
              <a
                href={configureUrl}
                target="_blank"
                rel="noopener noreferrer"
                onMouseDown={(event) => event.stopPropagation()}
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                Add repos on GitHub
                <ExternalLink className="h-2.5 w-2.5" />
              </a>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
