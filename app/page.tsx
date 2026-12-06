import { fetchQuery } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import Home, { type HomeInitial } from "./HomeClient";

// Strona główna renderowana na serwerze z aktualnymi danymi (odświeżana co minutę),
// dzięki czemu teksty i zdjęcia hero są od razu w HTML-u. Po wczytaniu strona i tak
// przełącza się na dane na żywo z Convex.
export const revalidate = 60;
export const dynamic = "force-static"; // zapytania Convex mają no-store — tu świadomie cache z odświeżaniem co 60 s

async function loadInitial(): Promise<HomeInitial | undefined> {
  try {
    const [settings, pools, levels, schedule, prices, regulations, gallery, camps, about, instructors] = await Promise.all([
      fetchQuery(api.settings.get),
      fetchQuery(api.pools.list),
      fetchQuery(api.levels.list),
      fetchQuery(api.schedule.list, {}),
      fetchQuery(api.prices.list),
      fetchQuery(api.regulations.list),
      fetchQuery(api.images.list, { category: "gallery" }),
      fetchQuery(api.images.list, { category: "camps" }),
      fetchQuery(api.images.list, { category: "about" }),
      fetchQuery(api.instructors.list),
    ]);
    return { settings, pools, levels, schedule, prices, regulations, gallery, camps, about, instructors };
  } catch {
    return undefined; // baza niedostępna przy budowaniu — strona dociągnie dane w przeglądarce
  }
}

export default async function Page() {
  return <Home initial={await loadInitial()} />;
}
