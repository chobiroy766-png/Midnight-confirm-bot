import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Guild,
  GuildMember,
  ModalBuilder,
  ModalSubmitInteraction,
  MessageFlags,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
  ButtonInteraction,
  ChatInputCommandInteraction,
} from 'discord.js';
import type { GuildSettings } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/db';
import { logger } from '../lib/logger';
import { brandEmbed, errReply, stars } from '../lib/embeds';
import { logActivity } from '../lib/activity';
import { getSettings } from './settings';
import { isStaff } from '../lib/permissions';

export async function sendVouchRequest(
  guild: Guild,
  channel: TextChannel,
  ticket: { id: string; number: number; openerId: string; helperId: string },
  settings: GuildSettings,
) {
  const embed = brandEmbed(settings.embedColor)
    .setTitle('⭐ How was your carry?')
    .setDescription(`${settings.vouchRequestMessage}\n\n**Helper:** <@${ticket.helperId}>`);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`v:open:${ticket.id}`).setLabel('Leave a vouch').setEmoji('⭐').setStyle(ButtonStyle.Primary),
  );
  await channel
    .send({ content: `<@${ticket.openerId}>`, embeds: [embed], components: [row], allowedMentions: { users: [ticket.openerId] } })
    .catch((err) => logger.warn({ err }, 'Failed to send vouch request'));
  const user = await guild.client.users.fetch(ticket.openerId).catch(() => null);
  await user
    ?.send(`Your ticket **#${ticket.number}** in **${guild.name}** is complete! Use the **Leave a vouch** button in the ticket channel, or run \`/vouch\` in the server.`)
    .catch(() => null);
}

/** Shows the vouch modal after validating the customer is allowed to vouch. */
export async function openVouchModal(i: ButtonInteraction | ChatInputCommandInteraction, ticketId?: string) {
  const ticket = ticketId
    ? await prisma.ticket.findUnique({ where: { id: ticketId }, include: { vouch: true } })
    : await prisma.ticket.findFirst({
        where: { guildId: i.guildId!, openerId: i.user.id, status: 'FINISHED', vouch: null, claimedById: { not: null } },
        orderBy: { finishedAt: 'desc' },
        include: { vouch: true },
      });

  if (!ticket) return i.reply(errReply('You have no completed tickets waiting for a vouch.'));
  if (ticket.openerId !== i.user.id) return i.reply(errReply('Only the customer of this ticket can leave a vouch.'));
  if (ticket.status !== 'FINISHED' || !ticket.claimedById) return i.reply(errReply('This ticket is not completed yet.'));
  if (ticket.vouch) return i.reply(errReply('You already vouched for this ticket. Thank you!'));

  const modal = new ModalBuilder().setCustomId(`v:modal:${ticket.id}`).setTitle(`Vouch for ticket #${ticket.number}`);
  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder().setCustomId('rating').setLabel('Rating (1-5)').setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(1).setRequired(true).setPlaceholder('5'),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder().setCustomId('review').setLabel('Your review').setStyle(TextInputStyle.Paragraph).setMinLength(5).setMaxLength(800).setRequired(true).setPlaceholder('Fast, friendly, carried me through!'),
    ),
  );
  return i.showModal(modal);
}

const vouchSchema = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  review: z.string().trim().min(5).max(800),
});

export async function submitVouch(i: ModalSubmitInteraction, ticketId: string) {
  if (!i.guild) return;
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const parsed = vouchSchema.safeParse({
    rating: i.fields.getTextInputValue('rating'),
    review: i.fields.getTextInputValue('review'),
  });
  if (!parsed.success) return void (await i.editReply('❌ Rating must be a number from 1 to 5 and the review at least 5 characters.'));

  const ticket = await prisma.ticket.findUnique({ where: { id: ticketId } });
  if (!ticket || ticket.openerId !== i.user.id || ticket.status !== 'FINISHED' || !ticket.claimedById) {
    return void (await i.editReply('❌ You cannot vouch for this ticket.'));
  }

  let vouch;
  try {
    vouch = await prisma.vouch.create({
      data: {
        guildId: ticket.guildId,
        ticketId: ticket.id,
        customerId: i.user.id,
        helperId: ticket.claimedById,
        rating: parsed.data.rating,
        review: parsed.data.review,
      },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') return void (await i.editReply('❌ You already vouched for this ticket.'));
    logger.error({ err }, 'Failed to create vouch');
    return void (await i.editReply('❌ Could not save your vouch. Please try again.'));
  }

  const settings = await getSettings(i.guild);
  const embed = brandEmbed(settings.embedColor)
    .setTitle(`${stars(vouch.rating)}  Vouch • Ticket #${ticket.number}`)
    .setDescription(`“${vouch.review}”`)
    .addFields({ name: 'Customer', value: `<@${vouch.customerId}>`, inline: true }, { name: 'Helper', value: `<@${vouch.helperId}>`, inline: true }, { name: 'Rating', value: `${vouch.rating}/5`, inline: true });

  if (settings.vouchChannelId) {
    try {
      const ch = i.guild.channels.cache.get(settings.vouchChannelId) ?? (await i.guild.channels.fetch(settings.vouchChannelId));
      if (ch?.isTextBased()) {
        const msg = await ch.send({ embeds: [embed], allowedMentions: { parse: [] } });
        await prisma.vouch.update({ where: { id: vouch.id }, data: { messageId: msg.id } });
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to publish vouch');
    }
  }
  await logActivity(ticket.guildId, 'VOUCH_CREATED', i.user.id, { ticketId: ticket.id, targetId: vouch.helperId, data: { rating: vouch.rating } });

  // Remove the button from the request message, best effort.
  if (i.isFromMessage()) await i.message.edit({ components: [] }).catch(() => null);
  await i.editReply('✅ Thanks! Your vouch has been submitted.');
}

export async function helperStats(guildId: string, helperId: string) {
  const [agg, recent, handled] = await Promise.all([
    prisma.vouch.aggregate({ where: { guildId, helperId, status: 'PUBLISHED' }, _count: true, _avg: { rating: true } }),
    prisma.vouch.findMany({ where: { guildId, helperId, status: 'PUBLISHED' }, orderBy: { createdAt: 'desc' }, take: 5, include: { ticket: { select: { number: true } } } }),
    prisma.ticket.count({ where: { guildId, claimedById: helperId, status: 'FINISHED' } }),
  ]);
  return { count: agg._count, avg: agg._avg.rating ?? 0, recent, handled };
}

export async function leaderboard(guildId: string) {
  return prisma.vouch.groupBy({
    by: ['helperId'],
    where: { guildId, status: 'PUBLISHED' },
    _count: { _all: true },
    _avg: { rating: true },
    orderBy: { _count: { helperId: 'desc' } },
    take: 10,
  });
}

export async function moderateVouch(guild: Guild, member: GuildMember, ticketNumber: number, remove: boolean) {
  const settings = await getSettings(guild);
  if (!isStaff(member, settings)) return 'Only staff can moderate vouches.';
  const vouch = await prisma.vouch.findFirst({ where: { guildId: guild.id, ticket: { number: ticketNumber } } });
  if (!vouch) return `No vouch found for ticket #${ticketNumber}.`;
  if (remove && vouch.status === 'REMOVED') return 'That vouch is already removed.';
  if (!remove && vouch.status === 'PUBLISHED') return 'That vouch is already published.';

  if (remove && vouch.messageId && settings.vouchChannelId) {
    const ch = guild.channels.cache.get(settings.vouchChannelId);
    if (ch?.isTextBased()) await ch.messages.delete(vouch.messageId).catch(() => null);
  }
  await prisma.vouch.update({
    where: { id: vouch.id },
    data: { status: remove ? 'REMOVED' : 'PUBLISHED', moderatedById: member.id, moderatedAt: new Date() },
  });
  await logActivity(guild.id, remove ? 'VOUCH_REMOVED' : 'VOUCH_RESTORED', member.id, { ticketId: vouch.ticketId, targetId: vouch.helperId });
  return `${remove ? 'Removed' : 'Restored'} the vouch for ticket #${ticketNumber}${remove ? '' : ' (it will not be re-posted automatically)'}.`;
}
