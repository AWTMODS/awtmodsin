"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import { AppCategory } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { getAppUrl } from "@/lib/utils";
import {
  SearchSuggestionsDropdown,
  useSearchSuggestions,
} from "@/components/search/search-suggestions";

interface SearchBarClientProps {
  initialQuery?: string;
  categories: AppCategory[];
  currentCategory?: string;
}

export function SearchBarClient({
  initialQuery = "",
  categories,
  currentCategory = "",
}: SearchBarClientProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedCat, setSelectedCat] = useState(currentCategory);
  const [isSuggestOpen, setIsSuggestOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const boxRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  const { suggestions, isLoading } = useSearchSuggestions(query, selectedCat);

  useEffect(() => {
    setActiveIndex(-1);
  }, [query, selectedCat]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setIsSuggestOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  const navigateSearch = () => {
    setIsSuggestOpen(false);
    const params = new URLSearchParams();
    if (query.trim()) params.set("q", query.trim());
    if (selectedCat) params.set("category", selectedCat);
    router.push(`/search?${params.toString()}`);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (activeIndex >= 0 && activeIndex < suggestions.length) {
      setIsSuggestOpen(false);
      router.push(getAppUrl(suggestions[activeIndex].slug));
      return;
    }
    navigateSearch();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isSuggestOpen || suggestions.length === 0) {
      if (e.key === "Escape") setIsSuggestOpen(false);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === "Escape") {
      setIsSuggestOpen(false);
    }
  };

  const handleClear = () => {
    setQuery("");
    setIsSuggestOpen(false);
    router.push("/search");
  };

  return (
    <form onSubmit={handleSearch} className="space-y-3">
      <div ref={boxRef} className="relative z-30">
        <div className="flex items-center rounded-2xl border border-border bg-card p-1.5 shadow-sm focus-within:ring-2 focus-within:ring-primary focus-within:border-transparent transition-all">
          <Search className="h-5 w-5 text-muted-foreground ml-3 shrink-0" />
          <input
            type="text"
            placeholder="Search by app name, package, or developer..."
            value={query}
            onFocus={() => setIsSuggestOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              setIsSuggestOpen(true);
            }}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            className="w-full bg-transparent px-3 py-2 text-sm sm:text-base text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={handleClear}
              className="p-1 rounded-full text-muted-foreground hover:text-foreground mr-1"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <Button type="submit" size="default" className="rounded-xl px-5 shrink-0">
            Search
          </Button>
        </div>
        <SearchSuggestionsDropdown
          query={query}
          suggestions={suggestions}
          isLoading={isLoading}
          isOpen={isSuggestOpen}
          activeIndex={activeIndex}
          onSelectApp={(item) => {
            setIsSuggestOpen(false);
            router.push(getAppUrl(item.slug));
          }}
          onSearchAll={navigateSearch}
        />
      </div>

      {/* Category selector */}
      <div className="flex items-center justify-center gap-2 overflow-x-auto pb-1 text-xs">
        <button
          type="button"
          onClick={() => setSelectedCat("")}
          className={`px-3 py-1 rounded-full border transition-colors ${
            !selectedCat
              ? "bg-primary text-primary-foreground border-transparent font-medium"
              : "border-border text-muted-foreground hover:text-foreground hover:bg-muted"
          }`}
        >
          All Genres
        </button>
        {categories.slice(0, 6).map((cat) => (
          <button
            key={cat.id}
            type="button"
            onClick={() => setSelectedCat(cat.slug)}
            className={`px-3 py-1 rounded-full border transition-colors shrink-0 ${
              selectedCat === cat.slug
                ? "bg-primary text-primary-foreground border-transparent font-medium"
                : "border-border text-muted-foreground hover:text-foreground hover:bg-muted"
            }`}
          >
            {cat.name}
          </button>
        ))}
      </div>
    </form>
  );
}

