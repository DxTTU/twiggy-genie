import fs from "fs";
import path from "path";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

async function main() {
  const dataDir = path.join(process.cwd(), "data", "twiggy_genie_v1");
  const restaurants: RestaurantRow[] = JSON.parse(
    fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf-8")
  );
  const dishes: DishRow[] = JSON.parse(fs.readFileSync(path.join(dataDir, "dishes.json"), "utf-8"));

  let restaurantCount = 0;
  let dishCount = 0;
  const errors: string[] = [];

  for (const r of restaurants) {
    try {
      const data = {
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description ?? "",
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: Boolean(r.is_open),
        priceBand: r.price_band,
      };
      await prisma.restaurant.upsert({ where: { id: r.id }, create: { id: r.id, ...data }, update: data });
      restaurantCount++;
    } catch (e) {
      errors.push(`restaurant ${r.id}: ${(e as Error).message}`);
    }
  }

  // Chunked transactions keep SQLite happy and seeding fast; upserts stay idempotent.
  const CHUNK = 250;
  for (let i = 0; i < dishes.length; i += CHUNK) {
    const chunk = dishes.slice(i, i + CHUNK);
    try {
      await prisma.$transaction(
        chunk.map((d) => {
          const data = {
            restaurantId: d.restaurant_id,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: Boolean(d.jain_friendly),
            spiceLevel: d.spice_level,
            allergens: JSON.stringify(d.allergens ?? []),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
            available: true,
          };
          return prisma.dish.upsert({ where: { id: d.id }, create: { id: d.id, ...data }, update: data });
        })
      );
      dishCount += chunk.length;
    } catch (e) {
      errors.push(`dishes chunk @${i}: ${(e as Error).message}`);
    }
  }

  const [dbRestaurants, dbDishes] = await Promise.all([prisma.restaurant.count(), prisma.dish.count()]);
  console.log(`Seeded restaurants: ${restaurantCount}/${restaurants.length} (db total ${dbRestaurants})`);
  console.log(`Seeded dishes: ${dishCount}/${dishes.length} (db total ${dbDishes})`);
  if (errors.length > 0) {
    console.error(`Errors (${errors.length}):\n${errors.join("\n")}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
