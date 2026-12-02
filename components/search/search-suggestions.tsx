"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, Loader2, Search } from "lucide-react";
import { AppIcon } from "@/components/applications/app-icon";
import { getAppUrl } from "@/lib/utils";

export interface SearchSuggestion {
  id: string;
  name: string;
  slug: string;
  package_name?: string | null;
  developer?: string | null;
  icon_url?: string | null;
  platform?: string | null;
  category_name?: string | null;
  version_name?: string | null;
}

export function useSearchSuggestions(query: string, categorySlug = "") {
  const [suggestions, setSuggestions] = useState<SearchSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSuggestions([]);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setIsLoading(true);
      try {
        const params = new URLSearchParams({ q: trimmed, limit: "7" });
        if (categorySlug) params.set("category", categorySlug);
        const res = await fetch(`/api/search/suggest?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          setSuggestions([]);
          return;
        }
        const data = await res.json();
        setSuggestions(Array.isArray(data?.suggestions) ? data.suggestions : []);
      } catch (err: any) {
        if (err?.name !== "AbortError") {
          setSuggestions([]);
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, categorySlug]);

  return { suggestions, isLoading };
}

function highlightMatch(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <span className="text-emerald-400 font-bold">{text.slice(idx, idx + q.length)}</span>
      {text.slice(idx + q.length)}
    </>
  );
}

interface SearchSuggestionsDropdownProps {
  query: string;
  suggestions: SearchSuggestion[];
  isLoading: boolean;
  isOpen: boolean;
  activeIndex: number;
  onSelectApp: (item: SearchSuggestion) => void;
  onSearchAll: () => void;
}

export function SearchSuggestionsDropdown({
  query,
  suggestions,
  isLoading,
  isOpen,
  activeIndex,
  onSelectApp,
  onSearchAll,
}: SearchSuggestionsDropdownProps) {
  const trimmed = query.trim();
  if (!isOpen || !trimmed) return null;

  return (
    <div
      role="listbox"
      className="absolute left-0 right-0 top-full mt-2 z-50 rounded-2xl border border-border bg-card/98 backdrop-blur-md shadow-2xl overflow-hidden text-left"
    >
      {isLoading && suggestions.length === 0 ? (
        <div className="flex items-center gap-2.5 px-4 py-3.5 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          <span>Searching suggestions for &ldquo;{trimmed}&rdquo;...</span>
        </div>
      ) : suggestions.length > 0 ? (
        <div className="divide-y divide-border/50 max-h-80 overflow-y-auto">
          {suggestions.map((item, idx) => {
            const isActive = idx === activeIndex;
            const href = getAppUrl(item.slug);
            return (
              <Link
                key={item.id}
                href={href}
                role="option"
                aria-selected={isActive}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelectApp(item);
                }}
                className={`flex items-center gap-3 px-3.5 py-2.5 transition-colors ${
                  isActive ? "bg-secondary/90" : "hover:bg-secondary/60"
                }`}
              >
                <div className="relative h-9 w-9 rounded-xl overflow-hidden shrink-0 border border-border/60 bg-secondary">
                  <AppIcon
                    src={item.icon_url}
                    alt={item.name}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-foreground truncate">
                    {highlightMatch(item.name, trimmed)}
                  </div>
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground truncate">
                    {item.version_name && (
                      <span className="font-mono text-emerald-500 dark:text-emerald-400 font-semibold">
                        {item.version_name}
                      </span>
                    )}
                    {item.category_name && <span>• {item.category_name}</span>}
                    {item.package_name && (
                      <span className="hidden sm:inline truncate opacity-75">• {item.package_name}</span>
                    )}
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0" />
              </Link>
            );
          })}
        </div>
      ) : (
        <div className="px-4 py-3 text-xs text-muted-foreground">
          No instant matches for &ldquo;{trimmed}&rdquo;
        </div>
      )}

      <button
        type="button"
        onMouseDown={(e) => {
          e.preventDefault();
          onSearchAll();
        }}
        className="w-full flex items-center justify-between px-4 py-2.5 bg-secondary/40 hover:bg-secondary/80 border-t border-border/60 text-xs font-semibold text-foreground transition-colors"
      >
        <span className="flex items-center gap-2 truncate">
          <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="truncate">Search all results for &ldquo;{trimmed}&rdquo;</span>
        </span>
        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
      </button>
    </div>
  );
}
