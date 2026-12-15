import { createClient } from "@supabase/supabase-js";
import { createGuestClient, isGuestMode, seedGuestTable } from "./guestClient";
import { SEED_ACTORS, SEED_SCRIPTS, START_MONTH, START_YEAR } from "../constants";

const guest = isGuestMode();

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

console.log("Supabase URL:", supabaseUrl);
console.log(
  "Supabase Key:",
  supabaseAnonKey ? "✅ Loaded (hidden)" : "❌ Missing"
);

if (!guest && (!supabaseUrl || !supabaseAnonKey)) {
  throw new Error(
    "Missing Supabase environment variables. Please check your .env.local file."
  );
}

// Guests play against a copy of the starting world kept in this browser.
// A game month passes every minute so they can see a film come out in one sitting.
const GUEST_MONTH_HOURS = 1 / 60;

function createHollywoodGuestClient() {
  const now = new Date().toISOString();
  seedGuestTable("actors", SEED_ACTORS.map((a) => ({
    id: a.id, name: a.name, age: a.age, gender: a.gender, tier: a.tier,
    salary: a.salary, reputation: a.reputation, skill: a.skill, genres: a.genres,
    status: a.status, bio: a.bio ?? null, visual_description: a.visualDescription ?? null,
    personality: a.personality ?? [], relationships: a.relationships ?? {},
    gossip: (a as any).gossip ?? [], hired_by: null, created_at: now,
  })));
  seedGuestTable("scripts", SEED_SCRIPTS.map((sc, i) => ({
    id: sc.id, title: sc.title, genre: sc.genre, quality: sc.quality,
    complexity: sc.complexity, base_cost: sc.baseCost, description: sc.description,
    tagline: sc.tagline, required_cast: sc.requiredCast, tone: sc.tone,
    created_at: new Date(Date.now() - i * 1000).toISOString(),
  })));
  seedGuestTable("global_game_clock", [{
    id: 1, month: START_MONTH, year: START_YEAR, last_advanced_at: now,
    advance_interval_hours: GUEST_MONTH_HOURS, created_at: now,
  }]);

  const client: any = createGuestClient();
  const from = client.from.bind(client);

  // Stand-in for the server cron that moves the shared clock forward.
  const rollClock = async () => {
    const { data } = await from("global_game_clock").select("*").eq("id", 1).maybeSingle();
    if (!data) return;
    const step = data.advance_interval_hours * 3600 * 1000;
    let { month, year } = data;
    let last = new Date(data.last_advanced_at).getTime();
    if (Date.now() - last < step) return;
    while (Date.now() - last >= step) {
      last += step;
      month += 1;
      if (month > 12) { month = 1; year += 1; }
    }
    await from("global_game_clock").update({ month, year, last_advanced_at: new Date(last).toISOString() }).eq("id", 1);
  };

  // Local versions of the database functions the game calls.
  const rpcs: Record<string, (args: any) => Promise<any>> = {
    close_expired_auctions: async () => {
      const { data: bids } = await from("bids").select("*").eq("is_active", true);
      const expired = (bids ?? []).filter((b: any) => new Date(b.expires_at).getTime() <= Date.now());
      const byScript = new Map<string, any>();
      for (const b of expired.sort((a: any, z: any) => z.amount - a.amount)) if (!byScript.has(b.script_id)) byScript.set(b.script_id, b);
      const { data: clock } = await from("global_game_clock").select("*").eq("id", 1).maybeSingle();
      for (const bid of byScript.values()) {
        const { data: script } = await from("scripts").select("*").eq("id", bid.script_id).maybeSingle();
        const { data: state } = await from("game_state").select("*").eq("user_id", bid.user_id).maybeSingle();
        const event = (event_type: string, title: string, description: string) => from("game_events").insert({
          user_id: bid.user_id, event_type, title, description,
          month: clock?.month ?? START_MONTH, year: clock?.year ?? START_YEAR, is_read: false, is_global: false,
        });
        if (script && state && state.balance >= bid.amount) {
          await from("game_state").update({ balance: state.balance - bid.amount }).eq("user_id", bid.user_id);
          await from("owned_scripts").insert({
            user_id: bid.user_id, script_id: script.id, title: script.title, genre: script.genre,
            quality: script.quality, complexity: script.complexity, purchase_price: bid.amount,
            description: script.description, tagline: script.tagline, required_cast: script.required_cast,
            tone: script.tone, acquired_at: new Date().toISOString(),
          });
          await event("GOOD", "AUCTION WON", `Rights to "${script.title}" secured for $${bid.amount.toLocaleString()}!`);
          await from("scripts").delete().eq("id", script.id);
        } else if (script) {
          await event("BAD", "AUCTION FAILED", `Insufficient funds for "${script.title}". Need $${bid.amount.toLocaleString()}.`);
        }
        await from("bids").update({ is_active: false }).eq("script_id", bid.script_id);
      }
      return { data: null, error: null };
    },
    check_contract_expiration: async ({ current_month, current_year }) => {
      const { data: contracts } = await from("actor_contracts").select("*").eq("status", "active");
      const expired: string[] = [];
      const extended: string[] = [];
      for (const c of contracts ?? []) {
        if (current_year * 12 + current_month < c.start_year * 12 + c.start_month + c.duration_months) continue;
        const { data: actor } = await from("actors").select("*").eq("id", c.actor_id).maybeSingle();
        if (actor?.status === "In Production") {
          await from("actor_contracts").update({ duration_months: c.duration_months + 1 }).eq("id", c.id);
          extended.push(c.id);
        } else {
          await from("actor_contracts").update({ status: "expired" }).eq("id", c.id);
          await from("actors").update({ hired_by: null, status: "Available" }).eq("id", c.actor_id);
          expired.push(c.id);
        }
      }
      return { data: [{ expired_contracts: expired, extended_contracts: extended }], error: null };
    },
    get_player_award_stats: async () => ({ data: [], error: null }),
    transfer_money: async () => ({ data: null, error: { message: "Studios can't send money in guest mode." } }),
  };
  client.rpc = async (name: string, args: any = {}) =>
    rpcs[name] ? rpcs[name](args) : { data: null, error: null };

  client.from = (table: string) => {
    if (table !== "global_game_clock") return from(table);
    const q = from(table);
    const then = q.then.bind(q);
    q.then = (res: any, rej: any) => rollClock().then(() => then(res, rej), rej);
    return q;
  };
  return client;
}

export const supabase = guest ? createHollywoodGuestClient() : createClient(supabaseUrl!, supabaseAnonKey!, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false, // Don't auto-detect session from URL
  },
  global: {
    headers: {
      "x-client-info": "hollywood-tycoon-xp",
    },
  },
});

// Types for our database
export interface Profile {
  id: string;
  username: string;
  avatar_url: string | null;
  industry_clout?: number; // Optional until migration is run
  created_at: string;
  updated_at: string;
}

export interface GameSave {
  id: string;
  user_id: string;
  save_name: string;
  game_state: any; // GameState type
  is_auto_save: boolean;
  created_at: string;
  updated_at: string;
}
