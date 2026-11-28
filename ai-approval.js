// ai-approval.js — the AI only answers people the bot owner has approved.
//
// • The owner (BOT_OWNER_ID) always gets answers.
// • Anyone else: the owner gets a DM with the question and 4 buttons:
//     ✅ Approve once   — answer this one question
//     ⭐ Always allow   — answer it and let this person use the AI freely from now on
//     ✖️ Deny           — tell them it was declined
//     ⛔ Block          — ignore them silently from now on (no more DMs to the owner)
// • One open request per person at a time, so nobody can flood the owner's DMs.
// • /aiaccess (owner only) lists / allows / revokes / unblocks people.

import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} from "discord.js";
import { ObjectId } from "mongodb";

const REQUEST_TTL_MS = 24 * 60 * 60 * 1000; // an unanswered request expires after a day

export const aiAccessCommand = new SlashCommandBuilder()
  .setName("aiaccess")
  .setDescription("Bot owner: manage who may use the AI")
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setDMPermission(true)
  .addSubcommand(s => s.setName("list").setDescription("Show allowed and blocked users + open requests"))
  .addSubcommand(s =>
    s.setName("allow").setDescription("Always allow a user to use the AI")
      .addUserOption(o => o.setName("user").setDescription("User").setRequired(true))
  )
  .addSubcommand(s =>
    s.setName("revoke").setDescription("Remove a user's AI access (they need approval again)")
      .addUserOption(o => o.setName("user").setDescription("User").setRequired(true))
  )
  .addSubcommand(s =>
    s.setName("block").setDescription("Block a user from the AI (no more approval requests from them)")
      .addUserOption(o => o.setName("user").setDescription("User").setRequired(true))
  )
  .addSubcommand(s =>
    s.setName("unblock").setDescription("Unblock a user (they can request approval again)")
      .addUserOption(o => o.setName("user").setDescription("User").setRequired(true))
  );

export function createAiApproval({ client, db, ownerId, enabled = true, callGroq, getGuildConfig, sendLog }) {
  const requests = db.collection("aiRequests");
  const access = db.collection("aiAccess"); // { _id: userId, status: "allowed" | "blocked", tag, by, at }
  requests.createIndex({ createdAt: 1 }, { expireAfterSeconds: 14 * 86400 }).catch(console.error);
  requests.createIndex({ userId: 1, status: 1 }).catch(console.error);

  const cache = new Map(); // userId -> "allowed" | "blocked"
  let loaded = false;

  async function load() {
    if (loaded) return;
    for (const d of await access.find({}).toArray()) cache.set(d._id, d.status);
    loaded = true;
  }

  async function statusOf(userId) {
    if (userId === ownerId) return "owner";
    await load();
    return cache.get(userId) || "none";
  }

  async function setAccess(user, status, by) {
    if (status) {
      await access.updateOne({ _id: user.id }, { $set: { status, tag: user.tag ?? user.username, by, at: new Date() } }, { upsert: true });
      cache.set(user.id, status);
    } else {
      await access.deleteOne({ _id: user.id });
      cache.delete(user.id);
    }
  }

  const chunks = text => (text.length <= 1990 ? [text] : text.match(/[\s\S]{1,1900}/g) || [text]);

  // Called before every AI answer. Returns { allow: true } or { allow: false, notice }
  async function gate({ user, guild, channel, message, text, source }) {
    if (!enabled) return { allow: true };
    const st = await statusOf(user.id);
    if (st === "owner" || st === "allowed") return { allow: true };
    if (st === "blocked") return { allow: false, notice: null };

    const open = await requests.findOne({ userId: user.id, status: "pending", createdAt: { $gt: new Date(Date.now() - REQUEST_TTL_MS) } });
    if (open) return { allow: false, notice: "⏳ You already have an AI request waiting for the bot owner's approval. Please wait." };

    const doc = {
      _id: new ObjectId(),
      userId: user.id,
      userTag: user.tag ?? user.username,
      guildId: guild?.id || null,
      guildName: guild?.name || null,
      channelId: channel?.id || null,
      messageId: message?.id || null,
      source, // "message" | "slash" | "dm"
      text: String(text).slice(0, 3000),
      status: "pending",
      createdAt: new Date()
    };
    await requests.insertOne(doc);

    const where = guild
      ? `**${guild.name}** • <#${channel.id}>${message ? ` • [jump](${message.url})` : ""}`
      : "Direct message to the bot";
    const id = doc._id.toString();
    try {
      const owner = await client.users.fetch(ownerId);
      const sent = await owner.send({
        embeds: [{
          color: 0x5865f2,
          title: "🤖 AI request — needs your approval",
          author: { name: doc.userTag, icon_url: user.displayAvatarURL?.() },
          description: doc.text.slice(0, 3500) || "*(empty)*",
          fields: [
            { name: "From", value: `<@${user.id}> (${doc.userTag})`, inline: true },
            { name: "User ID", value: user.id, inline: true },
            { name: "Where", value: where.slice(0, 1024) }
          ],
          footer: { text: `Request ${id.slice(-6)} • expires in 24h` },
          timestamp: new Date()
        }],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`ai:once:${id}`).setLabel("Approve once").setEmoji("✅").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`ai:always:${id}`).setLabel("Always allow").setEmoji("⭐").setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`ai:deny:${id}`).setLabel("Deny").setEmoji("✖️").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`ai:block:${id}`).setLabel("Block").setEmoji("⛔").setStyle(ButtonStyle.Danger)
        )]
      });
      await requests.updateOne({ _id: doc._id }, { $set: { ownerMessageId: sent.id, ownerChannelId: sent.channelId } });
    } catch (err) {
      console.error("AI approval: couldn't DM the owner:", err.message);
      await requests.deleteOne({ _id: doc._id });
      await sendLog(client, `⚠️ Couldn't DM the bot owner an AI approval request (${err.message}). Is the owner sharing a server with the bot and accepting DMs?`);
      return { allow: false, notice: "⚠️ The AI isn't available right now." };
    }

    return { allow: false, notice: "🔒 AI replies need the bot owner's approval. Your request was sent — you'll get the answer here once it's approved." };
  }

  async function deliver(doc, content, { prefixQuestion = false } = {}) {
    const user = await client.users.fetch(doc.userId).catch(() => null);
    if (doc.source === "dm" || !doc.channelId) {
      if (!user) return false;
      for (const p of chunks(content)) await user.send(p);
      return true;
    }
    const channel = await client.channels.fetch(doc.channelId).catch(() => null);
    if (!channel?.isTextBased()) {
      if (user) for (const p of chunks(content)) await user.send(p).catch(() => {});
      return !!user;
    }
    const original = doc.messageId ? await channel.messages.fetch(doc.messageId).catch(() => null) : null;
    if (original) {
      for (const p of chunks(content)) await original.reply({ content: p, allowedMentions: { repliedUser: true, parse: [] } });
      return true;
    }
    const head = prefixQuestion ? `<@${doc.userId}> asked: *${doc.text.slice(0, 200)}*\n\n` : `<@${doc.userId}> `;
    const parts = chunks(head + content);
    for (const p of parts) await channel.send({ content: p, allowedMentions: { users: [doc.userId] } });
    return true;
  }

  async function handleComponent(interaction) {
    const [, action, id] = interaction.customId.split(":");
    if (interaction.user.id !== ownerId) {
      await interaction.reply({ content: "❌ Only the bot owner can do this.", flags: 64 });
      return true;
    }
    let oid;
    try { oid = new ObjectId(id); } catch { return false; }

    const statusMap = { once: "approved", always: "approved", deny: "denied", block: "blocked" };
    const r = await requests.findOneAndUpdate(
      { _id: oid, status: "pending" },
      { $set: { status: statusMap[action] || "denied", decidedAt: new Date(), decision: action } },
      { returnDocument: "after" }
    );
    const doc = r?.value ?? r;
    if (!doc) {
      await interaction.reply({ content: "This request was already handled or has expired.", flags: 64 });
      return true;
    }
    await interaction.deferUpdate();

    const u = { id: doc.userId, tag: doc.userTag };
    let result = "";
    let preview = "";

    if (action === "always") await setAccess(u, "allowed", interaction.user.id);
    if (action === "block") await setAccess(u, "blocked", interaction.user.id);

    if (action === "once" || action === "always") {
      try {
        const cfg = doc.guildId ? await getGuildConfig(doc.guildId) : null;
        const reply = await callGroq(doc.userId, doc.text, cfg?.aiPersonality, cfg?.aiMaxTokens);
        const ok = await deliver(doc, reply, { prefixQuestion: doc.source === "slash" });
        preview = reply.slice(0, 900);
        result = (action === "always" ? "⭐ Approved + always allowed" : "✅ Approved once") + (ok ? " — answer sent." : " — but I couldn't deliver the answer.");
      } catch (err) {
        console.error("AI approval: answer failed:", err);
        result = `⚠️ Approved, but the AI call failed: ${err.message}`;
      }
    } else if (action === "deny") {
      await deliver(doc, "❌ The bot owner declined your AI request.").catch(() => {});
      result = "✖️ Denied — they were told.";
    } else {
      result = "⛔ Blocked — they won't be able to send requests anymore. Undo with /aiaccess unblock.";
    }

    const old = interaction.message.embeds[0]?.toJSON() || {};
    old.color = action === "deny" || action === "block" ? 0xE74C3C : 0x2ECC71;
    old.fields = [...(old.fields || []), { name: "Decision", value: result.slice(0, 1024) }];
    if (preview) old.fields.push({ name: "Answer sent", value: preview });
    await interaction.editReply({ embeds: [old], components: [] }).catch(() => {});
    await sendLog(client, `🤖 AI request from ${doc.userTag}: ${action}`);
    return true;
  }

  async function handleCommand(interaction) {
    if (interaction.user.id !== ownerId) {
      return interaction.reply({ content: "❌ Only the bot owner can use this.", flags: 64 });
    }
    const sub = interaction.options.getSubcommand();
    await load();

    if (sub === "list") {
      const docs = await access.find({}).sort({ at: -1 }).limit(100).toArray();
      const open = await requests.countDocuments({ status: "pending", createdAt: { $gt: new Date(Date.now() - REQUEST_TTL_MS) } });
      const fmt = s => docs.filter(d => d.status === s).map(d => `<@${d._id}> (${d.tag || d._id})`).join("\n").slice(0, 1000) || "—";
      return interaction.reply({
        embeds: [{
          color: 0x5865f2,
          title: "🤖 AI access",
          description: enabled ? "Only you and the users below get AI answers without asking you first." : "⚠️ Owner approval is switched OFF (AI_REQUIRE_APPROVAL=false). Everyone can use the AI.",
          fields: [
            { name: "Always allowed", value: fmt("allowed") },
            { name: "Blocked", value: fmt("blocked") },
            { name: "Open requests", value: String(open), inline: true }
          ]
        }],
        flags: 64
      });
    }

    const user = interaction.options.getUser("user");
    if (user.id === ownerId) return interaction.reply({ content: "You're the owner — you always have access.", flags: 64 });

    if (sub === "allow") {
      await setAccess(user, "allowed", interaction.user.id);
      return interaction.reply({ content: `⭐ ${user.tag} can now use the AI without approval.`, flags: 64 });
    }
    if (sub === "revoke") {
      await setAccess(user, null);
      return interaction.reply({ content: `↩️ ${user.tag} needs your approval again for every AI request.`, flags: 64 });
    }
    if (sub === "block") {
      await setAccess(user, "blocked", interaction.user.id);
      return interaction.reply({ content: `⛔ ${user.tag} is blocked from the AI.`, flags: 64 });
    }
    if (sub === "unblock") {
      await setAccess(user, null);
      return interaction.reply({ content: `✅ ${user.tag} is unblocked (they need approval again).`, flags: 64 });
    }
  }

  return { gate, handleComponent, handleCommand, statusOf };
}
