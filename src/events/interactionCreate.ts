import {
  ActionRowBuilder,
  ButtonInteraction,
  Client,
  Events,
  Interaction,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { commands } from '../commands';
import { prisma } from '../lib/db';
import { logger } from '../lib/logger';
import { errReply } from '../lib/embeds';
import { claimTicket, closeTicket, createTicketFromPanel, deleteTicketChannel, finishTicket, reopenTicket } from '../services/tickets';
import { openVouchModal, submitVouch } from '../services/vouches';

async function ticketButton(i: ButtonInteraction<'cached'>, fn: () => Promise<{ ok: boolean; message: string }>) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const r = await fn();
  await i.editReply(r.ok ? `✅ ${r.message}` : `❌ ${r.message}`);
}

async function handleButton(i: ButtonInteraction) {
  if (!i.inCachedGuild()) return;
  const id = i.customId;
  if (id === 't:claim') return ticketButton(i, () => claimTicket(i.guild, i.member, i.channelId));
  if (id === 't:close') return ticketButton(i, () => closeTicket(i.guild, i.member, i.channelId));
  if (id === 't:finish') return ticketButton(i, () => finishTicket(i.guild, i.member, i.channelId));
  if (id === 't:reopen') return ticketButton(i, () => reopenTicket(i.guild, i.member, i.channelId));
  if (id === 't:delete') return ticketButton(i, () => deleteTicketChannel(i.guild, i.member, i.channelId));

  if (id.startsWith('p:open:')) {
    const categoryId = id.slice('p:open:'.length);
    const cat = await prisma.panelCategory.findUnique({ where: { id: categoryId } });
    if (!cat) return void (await i.reply(errReply('This ticket category no longer exists.')));
    if (cat.formQuestion) {
      const modal = new ModalBuilder().setCustomId(`p:modal:${cat.id}`).setTitle(cat.label.slice(0, 45));
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId('details').setLabel(cat.formQuestion.slice(0, 45)).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000),
        ),
      );
      return void (await i.showModal(modal));
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const r = await createTicketFromPanel(i.guild, i.member, cat.id, null);
    return void (await i.editReply(r.ok ? `✅ ${r.message}` : `❌ ${r.message}`));
  }

  if (id.startsWith('v:open:')) return void (await openVouchModal(i, id.slice('v:open:'.length)));
}

async function handleModal(i: ModalSubmitInteraction) {
  const id = i.customId;
  if (id.startsWith('p:modal:')) {
    if (!i.inCachedGuild()) return;
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const r = await createTicketFromPanel(i.guild, i.member, id.slice('p:modal:'.length), i.fields.getTextInputValue('details'));
    return void (await i.editReply(r.ok ? `✅ ${r.message}` : `❌ ${r.message}`));
  }
  if (id.startsWith('v:modal:')) return submitVouch(i, id.slice('v:modal:'.length));
}

export function registerInteractionHandler(client: Client) {
  client.on(Events.InteractionCreate, async (i: Interaction) => {
    try {
      if (i.isChatInputCommand()) {
        if (!i.inCachedGuild()) return void (await i.reply({ content: 'Midnight only works in servers.', flags: MessageFlags.Ephemeral }));
        await commands.get(i.commandName)?.execute(i);
      } else if (i.isAutocomplete()) {
        if (i.inCachedGuild()) await commands.get(i.commandName)?.autocomplete?.(i);
      } else if (i.isButton()) {
        await handleButton(i);
      } else if (i.isModalSubmit()) {
        await handleModal(i);
      }
    } catch (err) {
      logger.error({ err, customId: 'customId' in i ? i.customId : undefined, command: 'commandName' in i ? i.commandName : undefined }, 'Interaction failed');
      if (i.isRepliable()) {
        const payload = errReply('Something went wrong. Please try again in a moment.');
        try {
          if (i.deferred || i.replied) await i.followUp(payload);
          else await i.reply(payload);
        } catch {
          /* interaction expired */
        }
      }
    }
  });
}
