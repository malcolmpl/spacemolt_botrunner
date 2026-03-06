import type { Routine, RoutineContext } from "../bot.js";
import {
  isStationPoi,
  isScenicPoi,
  findStation,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  ensureFueled,
  navigateToSystem,
  factionDonateProfit,
  detectAndRecoverFromDeath,
  getModProfile,
  ensureModsFitted,
  readSettings,
  getSystemInfo,
  sleep,
} from "./common.js";

// ── Settings ─────────────────────────────────────────────────

type DepositMode = "storage" | "faction" | "sell";

function getScrapperSettings(username?: string): {
  depositMode: DepositMode;
  refuelThreshold: number;
  repairThreshold: number;
  system: string;
  homeSystem: string;
} {
  const all = readSettings();
  const m = all.scrapper || {};
  const salvager = all.salvager || {};
  const botOverrides = username ? (all[username] || {}) : {};

  function parseDepositMode(val: unknown): DepositMode | null {
    if (val === "faction" || val === "sell" || val === "storage") return val;
    return null;
  }

  return {
    depositMode:
      parseDepositMode(botOverrides.depositMode) ??
      parseDepositMode(m.depositMode) ?? "sell",
    refuelThreshold: (m.refuelThreshold as number) || 50,
    repairThreshold: (m.repairThreshold as number) || 40,
    system:
      (botOverrides.system as string) ||
      (m.system as string) ||
      (salvager.system as string) || "",
    homeSystem:
      (botOverrides.homeSystem as string) ||
      (m.homeSystem as string) ||
      (salvager.homeSystem as string) || "",
  };
}

// ── Wreck parsing ─────────────────────────────────────────────

interface WreckItem {
  item_id: string;
  name: string;
  quantity: number;
}

interface Wreck {
  wreck_id: string;
  name: string;
  items: WreckItem[];
}

function parseWrecks(result: unknown): Wreck[] {
  if (!result || typeof result !== "object") return [];
  const r = result as Record<string, unknown>;
  const rawList = (
    Array.isArray(r) ? r :
    Array.isArray(r.wrecks) ? r.wrecks :
    Array.isArray(r.containers) ? r.containers :
    []
  ) as Array<Record<string, unknown>>;

  return rawList.map(w => {
    const rawItems = (
      Array.isArray(w.items) ? w.items :
      Array.isArray(w.cargo) ? w.cargo :
      Array.isArray(w.contents) ? w.contents :
      []
    ) as Array<Record<string, unknown>>;

    return {
      wreck_id: (w.wreck_id as string) || (w.id as string) || "",
      name: (w.name as string) || (w.type as string) || "wreck",
      items: rawItems.map(i => ({
        item_id: (i.item_id as string) || (i.id as string) || "",
        name: (i.name as string) || (i.item_id as string) || "",
        quantity: (i.quantity as number) || 1,
      })).filter(i => i.item_id),
    };
  }).filter(w => w.wreck_id);
}

// ── Deposit helper ────────────────────────────────────────────

async function depositAllCargo(ctx: RoutineContext, depositMode: DepositMode): Promise<void> {
  const { bot } = ctx;
  await bot.refreshCargo();
  const unloadedItems: string[] = [];

  for (const item of bot.inventory) {
    if (!item.itemId || item.quantity <= 0) continue;
    const lower = item.itemId.toLowerCase();
    if (lower.includes("fuel") || lower.includes("energy_cell")) continue;

    if (depositMode === "sell") {
      const sellResp = await bot.exec("sell", { item_id: item.itemId, quantity: item.quantity });
      if (sellResp.error) {
        await bot.exec("deposit_items", { item_id: item.itemId, quantity: item.quantity });
      }
    } else if (depositMode === "faction") {
      const fResp = await bot.exec("faction_deposit_items", { item_id: item.itemId, quantity: item.quantity });
      if (fResp.error) {
        await bot.exec("deposit_items", { item_id: item.itemId, quantity: item.quantity });
      }
    } else {
      await bot.exec("deposit_items", { item_id: item.itemId, quantity: item.quantity });
    }
    unloadedItems.push(`${item.quantity}x ${item.name}`);
  }

  if (unloadedItems.length > 0) {
    const label = depositMode === "sell" ? "market" : depositMode === "faction" ? "faction" : "storage";
    ctx.log("trade", `Deposited ${unloadedItems.join(", ")} → ${label}`);
  }
}

// ── Scrapper routine ──────────────────────────────────────────

/**
 * Scrapper routine — travels to target system, tows wrecks one by one back to
 * home station for scrapping:
 *
 * 1. Navigate to target system
 * 2. Scan system POIs
 * 3. For each POI: get wrecks → loot → tow → return home → dock → scrap → deposit → undock → back to POI
 * 4. After all POIs swept with no wrecks, return home and report "Scrapping done"
 */
export const scrapperRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  await bot.refreshStatus();
  const startSystem = bot.system;

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await sleep(30000); continue; }

    const settings = getScrapperSettings(bot.username);
    const homeSystem = settings.homeSystem || startSystem;
    const targetSystem = settings.system || homeSystem;
    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
    };

    // ── Fuel + hull check before departing ──
    yield "get_status";
    await bot.refreshStatus();

    yield "fuel_check";
    const fueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
    if (!fueled) {
      ctx.log("error", "Cannot refuel — waiting 30s...");
      await sleep(30000);
      continue;
    }

    await bot.refreshStatus();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= safetyOpts.hullThresholdPct) {
      ctx.log("system", `Hull at ${hullPct}% — repairing before departure`);
      await ensureDocked(ctx);
      await repairShip(ctx);
    }

    // ── Navigate to target system ──
    yield "navigate_to_target";
    if (bot.system !== targetSystem) {
      ctx.log("travel", `Navigating to target system ${targetSystem}...`);
      await ensureUndocked(ctx);
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        ctx.log("error", `Failed to reach target system ${targetSystem} — retrying in 30s`);
        await sleep(30000);
        continue;
      }
    }

    if (bot.state !== "running") break;

    // ── Scan system POIs ──
    yield "scan_system";
    ctx.log("scavenge", `Scanning system ${targetSystem} for wrecks...`);
    const { pois, systemId } = await getSystemInfo(ctx);
    if (systemId) bot.system = systemId;

    const scrapPois = pois.filter(p => !isStationPoi(p) && !isScenicPoi(p.type));

    if (scrapPois.length === 0) {
      ctx.log("error", "No scrapable POIs in this system — waiting 60s");
      await sleep(60000);
      continue;
    }

    ctx.log("scavenge", `Found ${scrapPois.length} POIs to scan`);

    let totalTowed = 0;

    // ── Visit each POI ──
    for (const poi of scrapPois) {
      if (bot.state !== "running") break;

      // Ensure we're in the target system before each POI
      if (bot.system !== targetSystem) {
        yield "navigate_to_target";
        await ensureUndocked(ctx);
        const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
        if (!arrived) {
          ctx.log("error", `Lost route back to ${targetSystem} — skipping remaining POIs`);
          break;
        }
      }

      // Travel to this POI
      yield "travel_to_poi";
      ctx.log("travel", `Traveling to ${poi.name}...`);
      await ensureUndocked(ctx);
      const travelResp = await bot.exec("travel", { target_poi: poi.id });
      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;

      // ── Process all wrecks at this POI (one tow trip per wreck) ──
      let wreckFound = true;
      while (wreckFound && bot.state === "running") {
        yield "get_wrecks";
        const wrecksResp = await bot.exec("get_wrecks");
        const wrecks = parseWrecks(wrecksResp.result);

        if (wrecks.length === 0) {
          wreckFound = false;
          ctx.log("scavenge", `No wrecks at ${poi.name}`);
          break;
        }

        // Take the first available wreck
        const wreck = wrecks[0];
        ctx.log("scavenge", `Found ${wrecks.length} wreck(s) at ${poi.name} — processing: ${wreck.name}`);

        // Step 1: Loot all items from wreck
        if (wreck.items.length > 0) {
          yield "loot_wreck";
          ctx.log("scavenge", `Looting ${wreck.items.length} item type(s) from ${wreck.name}`);
          for (const item of wreck.items) {
            if (bot.state !== "running") break;
            const lootResp = await bot.exec("loot_wreck", {
              wreck_id: wreck.wreck_id,
              item_id: item.item_id,
              quantity: item.quantity,
            });
            if (lootResp.error) {
              const msg = lootResp.error.message.toLowerCase();
              if (msg.includes("empty") || msg.includes("not found") || msg.includes("not in wreck")) break;
              if (msg.includes("no_space") || msg.includes("cargo space")) {
                ctx.log("scavenge", "Cargo full — proceeding to tow wreck");
                break;
              }
            } else {
              ctx.log("scavenge", `Looted ${item.quantity}x ${item.name}`);
            }
          }
        }

        if (bot.state !== "running") break;

        // Step 2: Tow the wreck to home station
        yield "tow_wreck";
        ctx.log("scavenge", `Towing ${wreck.name} (${wreck.wreck_id})...`);
        const towResp = await bot.exec("tow_wreck", { wreck_id: wreck.wreck_id });
        const alreadyTowing = towResp.error?.message?.toLowerCase().includes("already_towing")
          || towResp.error?.message?.toLowerCase().includes("already towing");
        if (towResp.error && !alreadyTowing) {
          ctx.log("error", `Tow failed for ${wreck.name}: ${towResp.error.message} — skipping`);
          wreckFound = true;
          continue;
        }

        if (alreadyTowing) {
          ctx.log("scavenge", `Already towing ${wreck.name} — heading to station to scrap`);
        } else {
          totalTowed++;
          ctx.log("scavenge", `Towing ${wreck.name} — returning to home system ${homeSystem}`);
        }

        if (bot.state !== "running") break;

        // Step 3: Return to home system
        yield "return_home";
        await ensureUndocked(ctx);
        const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (!returnFueled) {
          ctx.log("error", "Not enough fuel to return home — waiting 30s");
          await sleep(30000);
          break;
        }

        if (bot.system !== homeSystem) {
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
            break;
          }
        }

        if (bot.state !== "running") break;

        // Step 4: Find station and dock
        yield "dock";
        const { pois: homePois } = await getSystemInfo(ctx);
        const homeStation = findStation(homePois);
        if (!homeStation) {
          ctx.log("error", "No station found in home system — cannot scrap");
          break;
        }

        ctx.log("travel", `Traveling to station ${homeStation.name}...`);
        const stationTravelResp = await bot.exec("travel", { target_poi: homeStation.id });
        if (stationTravelResp.error && !stationTravelResp.error.message.includes("already")) {
          ctx.log("error", `Travel to station failed: ${stationTravelResp.error.message}`);
          break;
        }

        const dockResp = await bot.exec("dock");
        if (dockResp.error && !dockResp.error.message.includes("already")) {
          ctx.log("error", `Dock failed: ${dockResp.error.message}`);
          await sleep(5000);
          break;
        }
        bot.docked = true;

        if (bot.state !== "running") break;

        // Step 5: Scrap the towed wreck at station
        yield "scrap_wreck";
        ctx.log("scavenge", `Scrapping ${wreck.name} at ${homeStation.name}...`);
        const scrapResp = await bot.exec("scrap_wreck", { wreck_id: wreck.wreck_id });
        if (!scrapResp.error && scrapResp.result) {
          const sr = scrapResp.result as Record<string, unknown>;
          const items = (sr.items as Array<Record<string, unknown>>) || [];
          if (items.length > 0) {
            const names = items.map(i =>
              `${(i.quantity as number) || 1}x ${(i.name as string) || (i.item_id as string) || "material"}`
            ).join(", ");
            ctx.log("scavenge", `Scrapped: ${names}`);
          }
        } else if (scrapResp.error) {
          ctx.log("error", `Scrap failed: ${scrapResp.error.message}`);
        }

        // Step 6: Deposit all cargo
        yield "deposit_cargo";
        const creditsBefore = bot.credits;
        await depositAllCargo(ctx, settings.depositMode);
        await bot.refreshStatus();
        const earnings = bot.credits - creditsBefore;
        if (earnings > 0) {
          ctx.log("trade", `Earned ${earnings}cr`);
          await factionDonateProfit(ctx, earnings);
        }

        // Step 7: Refuel and repair while docked
        yield "refuel";
        await tryRefuel(ctx);
        yield "repair";
        await repairShip(ctx);

        // Step 8: Undock and navigate back to target system + POI
        yield "undock";
        const undockResp = await bot.exec("undock");
        if (undockResp.error && !undockResp.error.message.includes("already")) {
          ctx.log("error", `Undock failed: ${undockResp.error.message}`);
          await sleep(5000);
          break;
        }
        bot.docked = false;

        if (bot.state !== "running") break;

        // Navigate back to target system
        yield "navigate_to_target";
        if (bot.system !== targetSystem) {
          ctx.log("travel", `Navigating back to ${targetSystem}...`);
          const backFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
          if (!backFueled) {
            ctx.log("error", "Not enough fuel to return to target system");
            break;
          }
          const backArrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
          if (!backArrived) {
            ctx.log("error", `Failed to navigate back to ${targetSystem} — stopping POI sweep`);
            break;
          }
        }

        // Travel back to same POI to check for remaining wrecks
        yield "travel_to_poi";
        ctx.log("travel", `Returning to ${poi.name} for remaining wrecks...`);
        const backTravelResp = await bot.exec("travel", { target_poi: poi.id });
        if (backTravelResp.error && !backTravelResp.error.message.includes("already")) {
          ctx.log("error", `Travel back to ${poi.name} failed: ${backTravelResp.error.message}`);
          break;
        }
        bot.poi = poi.id;

        // Continue inner loop to check for more wrecks at this POI
        wreckFound = true;
      }
    }

    if (bot.state !== "running") break;

    // ── Sweep complete ──
    if (totalTowed === 0) {
      // No wrecks found anywhere — return home and report done
      if (bot.system !== homeSystem) {
        yield "return_home";
        ctx.log("travel", `No wrecks found — returning to home system ${homeSystem}`);
        await ensureUndocked(ctx);
        const homeFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (homeFueled) {
          await navigateToSystem(ctx, homeSystem, safetyOpts);
        }
      }

      await ensureDocked(ctx);
      ctx.log("info", "Scrapping done. No wrecks found in target system — waiting 60s before next sweep");
      await sleep(60000);
    } else {
      // Wrecks were processed — do a quick status log and immediately start next sweep
      const modProfile = getModProfile("scrapper");
      if (modProfile.length > 0) {
        await ensureDocked(ctx);
        await ensureModsFitted(ctx, modProfile);
      }
      yield "check_skills";
      await bot.checkSkills();
      await bot.refreshStatus();
      ctx.log("info", `Sweep complete — towed and scrapped ${totalTowed} wreck(s). Credits: ${bot.credits}`);
    }
  }
};
