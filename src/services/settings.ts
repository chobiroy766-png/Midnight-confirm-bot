import type { Guild } from 'discord.js';
import { prisma } from '../lib/db';

/** Ensures the guild + settings rows exist and returns fresh settings (read on every use, so dashboard edits apply instantly). */
export async function getSettings(guild: Guild) {
  await prisma.guild.upsert({
    where: { id: guild.id },
    update: { name: guild.name },
    create: { id: guild.id, name: guild.name },
  });
  return prisma.guildSettings.upsert({
    where: { guildId: guild.id },
    update: {},
    create: { guildId: guild.id },
  });
}
