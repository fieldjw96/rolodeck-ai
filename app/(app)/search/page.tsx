import type { Metadata } from "next";
import { Suspense } from "react";

import { ErrorBoundary } from "../../../lib/ui/error-boundary";
import { Search } from "./search";

export const metadata: Metadata = {
  title: "Search · Rolodeck AI",
};

export default function SearchPage() {
  return (
    <ErrorBoundary>
      {/* `Search` reads its two filters from `useSearchParams`, which Next requires a
          Suspense boundary for — the same reason `watchlist/page.tsx` has one. */}
      <Suspense>
        <Search />
      </Suspense>
    </ErrorBoundary>
  );
}
