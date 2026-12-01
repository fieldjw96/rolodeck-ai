import type { Metadata } from "next";
import { Suspense } from "react";

import { ErrorBoundary } from "../../../lib/ui/error-boundary";
import { Watchlist } from "./watchlist";

export const metadata: Metadata = {
  title: "Watchlist · Rolodeck AI",
};

export default function WatchlistPage() {
  return (
    <ErrorBoundary>
      {/* `Watchlist` reads its two filters from `useSearchParams`, which Next requires a
          Suspense boundary for. */}
      <Suspense>
        <Watchlist />
      </Suspense>
    </ErrorBoundary>
  );
}
