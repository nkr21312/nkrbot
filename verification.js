// verification.js — new-member verification for NKR.bot
//
// How it works
//  1. A member joins -> gets the "Unverified" role -> the bot pings them in the verification channel with the format.
//  2. The Unverified role is DENIED on every other channel (the bot sets this up itself, also on channels made later).
//     Safety net: if an unverified member still manages to post somewhere else, the message is deleted at once.
//  3. They post the filled-in format + a screenshot (one message, or text and screenshot in two messages).
//  4. The bot saves the text details, builds a readable .txt record,
//     and posts it to the staff review channel with Approve / Reject / Kick buttons.
//  5. Approve -> Unverified removed, Verified role (+ optional nickname / auto-role / welcome) given, member gets a DM.

import fs from "node:fs/promises";
import path from "node:path";
import fetch from "node-fetch";
import { ObjectId, GridFSBucket } from "mongodb";
import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  OverwriteType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  RoleSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} from "discord.js";

const TIME_ZONE = process.env.VERIFY_TIMEZONE || "Asia/Kolkata";
const SAVE_DIR = process.env.VERIFY_SAVE_DIR || ""; // optional: ALSO write .txt records to this folder on disk
const MAX_SHOTS = 4;
const MAX_SHOT_BYTES = 10 * 1024 * 1024;
const DRAFT_TTL_MS = 30 * 60 * 1000;

// ============================================================
// Helpers that don't need the bot (also used by the dashboard)
// ============================================================

export const VERIFY_FIELDS_DEFAULT = "Full Name | Name\nRank\nInvited by | Invited | Inviter | Referred by";

export const VERIFY_JOIN_DEFAULT =
  "Welcome {user} to **{server}**! 👋\n" +
  "This is your private verification channel. Copy the format below, fill it in and send it here " +
  "**with your screenshot attached** (text and screenshot can be in one message or two):\n" +
  "```\n{format}\n```";

// "Full Name | Name\nRank" -> [{ label: "Full Name", aliases: ["full name", "name"] }, ...]
export function parseFieldConfig(raw) {
  const list = String(raw || VERIFY_FIELDS_DEFAULT)
    .split(/\n|,/)
    .map(l => l.split("|").map(s => s.trim()).filter(Boolean))
    .filter(a => a.length)
    .slice(0, 10)
    .map(a => ({ label: a[0].slice(0, 40), aliases: a.map(x => x.toLowerCase().slice(0, 40)) }));
  return list.length ? list : parseFieldConfig(VERIFY_FIELDS_DEFAULT);
}

export function formatTemplateText(fields, requireShot) {
  return fields.map(f => `${f.label}:`).join("\n") + (requireShot ? "\nScreenshot of your stats: (attach the image)" : "");
}

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cleanVal = v => String(v || "").replace(/^[\s*_`~>|]+|[\s*_`~|]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 200);

// Reads "Label: value" lines. Tolerates bold/bullets, ":", "-", "=" separators,
// a value on the next line, and several fields on one line.
export function parseSubmission(text, fields) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const allAliases = fields.flatMap(f => f.aliases).sort((a, b) => b.length - a.length);
  const anyLabel = new RegExp(`(?:^|\\s)[*_\`]*(?:${allAliases.map(a => escRe(a).replace(/\s+/g, "\\s*")).join("|")})[*_\`]*\\s*[:：=\\-–—]`, "i");
  const out = {};

  for (const f of fields) {
    // longest alias first so "Full Name" wins over "Name"
    const aliases = [...f.aliases].sort((a, b) => b.length - a.length);
    const re = new RegExp(
      `(?:^|\\s)[\\s>*_\`•\\-]*(?:${aliases.map(a => escRe(a).replace(/\s+/g, "\\s*")).join("|")})[*_\`]*\\s*[:：=\\-–—]\\s*(.*)$`,
      "i"
    );
    for (let i = 0; i < lines.length; i++) {
      // "Name" must not match inside "Full Name"
      const m = lines[i].match(re);
      if (!m) continue;
      const before = lines[i].slice(0, m.index + (m[0].match(/^\s/) ? 1 : 0)).toLowerCase();
      if (/(full|user|display|nick)\s*$/.test(before) && !aliases.some(a => /full|user|display|nick/.test(a))) continue;
      let val = m[1] || "";
      // cut at the next label on the same line ("Full Name: Xia Rank: Gold")
      const nxt = val.match(anyLabel);
      if (nxt && nxt.index > 0) val = val.slice(0, nxt.index);
      else if (nxt && nxt.index === 0) val = "";
      // value on the next line
      if (!cleanVal(val) && i + 1 < lines.length && lines[i + 1].trim() && !anyLabel.test(lines[i + 1]) && !/screenshot/i.test(lines[i + 1])) {
        val = lines[i + 1];
      }
      val = cleanVal(val);
      if (val && !/^\(?attach/i.test(val)) {
        out[f.label] = val;
        break;
      }
    }
  }
  return out;
}

const pad2 = n => String(n).padStart(2, "0");

export function fmtTime(d, tz = TIME_ZONE) {
  if (!d) return "—";
  const date = new Date(d);
  if (isNaN(date)) return "—";
  let local;
  try {
    local = new Intl.DateTimeFormat("en-IN", {
      timeZone: tz, day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true, timeZoneName: "short"
    }).format(date);
  } catch {
    local = null;
  }
  const utc = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
  return local ? `${local}  (${utc})` : utc;
}

const transcriptClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

export function transcriptMessageHeader(message) {
  const name = message.member?.displayName || message.author?.displayName || message.author?.username || "Unknown";
  return `${name} (${message.author?.id ?? "?"}) ${transcriptClock.format(message.createdTimestamp)}`;
}

export function ageString(from, to = Date.now()) {
  const ms = new Date(to) - new Date(from);
  if (!(ms >= 0)) return "—";
  const days = Math.floor(ms / 86400000);
  if (days < 1) return `${Math.max(1, Math.floor(ms / 3600000))} hour(s)`;
  if (days < 31) return `${days} day(s)`;
  const months = Math.floor(days / 30.44);
  if (months < 12) return `${months} month(s)`;
  const y = Math.floor(months / 12), mo = months % 12;
  return `${y} year(s)${mo ? `, ${mo} month(s)` : ""}`;
}

const STATUS_LABEL = {
  pending: "PENDING REVIEW",
  approved: "APPROVED",
  rejected: "REJECTED",
  kicked: "REJECTED + KICKED",
  left: "LEFT THE SERVER BEFORE REVIEW"
};

export function recordCode(rec) {
  return `V-${rec.seq ?? "?"}`;
}

export function screenshotFileName(rec, i, original = "") {
  const ext = (String(original).match(/\.(png|jpe?g|webp|gif|heic|bmp)$/i)?.[1] || "png").toLowerCase();
  const user = String(rec.username || rec.userId).replace(/[^\w-]+/g, "_").slice(0, 32);
  return `${recordCode(rec)}_${user}_screenshot-${i + 1}.${ext}`;
}

export function txtFileName(rec) {
  const user = String(rec.username || rec.userId).replace(/[^\w-]+/g, "_").slice(0, 32);
  return `${recordCode(rec)}_${user}.txt`;
}

// The human-readable record. Self-contained: everything comes from the stored record.
export function buildVerificationTxt(rec) {
  const W = 66;
  const eq = "=".repeat(W), dash = "-".repeat(W);
  const row = (k, v) => {
    const lines = String(v ?? "—").split("\n");
    return `  ${k.padEnd(17)}: ${lines[0]}` + lines.slice(1).map(l => `\n  ${" ".repeat(17)}  ${l}`).join("");
  };
  const center = t => " ".repeat(Math.max(0, Math.floor((W - t.length) / 2))) + t;

  const out = [];
  out.push(eq, center("MEMBER VERIFICATION RECORD"), center(rec.guildName || ""), eq);
  out.push(row("Record ID", recordCode(rec)));
  out.push(row("Status", STATUS_LABEL[rec.status] || String(rec.status).toUpperCase()));
  out.push(row("Submitted", fmtTime(rec.submittedAt)));
  out.push(row("Server", `${rec.guildName || "?"} (ID ${rec.guildId})`));
  out.push(dash, "DISCORD ACCOUNT");
  out.push(row("Username", `@${rec.username || "?"}`));
  out.push(row("Display name", rec.displayName || "—"));
  out.push(row("User ID", rec.userId));
  out.push(row("Mention", `<@${rec.userId}>`));
  out.push(row("Account created", `${fmtTime(rec.accountCreatedAt)}\n${ageString(rec.accountCreatedAt, rec.submittedAt)} old when submitting`));
  out.push(row("Joined server", fmtTime(rec.joinedAt)));
  if (rec.avatarUrl) out.push(row("Avatar", rec.avatarUrl));
  out.push(dash, "SUBMITTED DETAILS");
  for (const [k, v] of Object.entries(rec.fields || {})) out.push(row(k, v));
  out.push(dash, "SCREENSHOT(S)");
  if (rec.screenshots?.length) {
    rec.screenshots.forEach((s, i) => {
      out.push(`  ${i + 1}. ${s.savedName}`);
      out.push(`     Original file : ${s.name} (${Math.max(1, Math.round((s.size || 0) / 1024))} KB)`);
      out.push(`     Stored        : in the bot database (download from the dashboard or /verification lookup)`);
    });
    if (rec.reviewChannelId && rec.reviewMessageId) {
      out.push(`  Review post      : https://discord.com/channels/${rec.guildId}/${rec.reviewChannelId}/${rec.reviewMessageId}`);
    }
  } else {
    out.push("  (none)");
  }
  out.push(dash, "STAFF REVIEW");
  out.push(row("Decision", STATUS_LABEL[rec.status] || rec.status));
  out.push(row("Reviewed by", rec.reviewedByTag ? `${rec.reviewedByTag} (ID ${rec.reviewedById})` : "—"));
  out.push(row("Reviewed at", rec.reviewedAt ? fmtTime(rec.reviewedAt) : "—"));
  out.push(row("Reason / note", rec.reviewReason || "—"));
  if (rec.rolesGiven?.length) out.push(row("Roles given", rec.rolesGiven.join(", ")));
  if (rec.history?.length) {
    out.push(dash, "HISTORY");
    for (const h of rec.history) out.push(`  • ${fmtTime(h.at)} — ${h.text}`);
  }
  out.push(dash, "ORIGINAL MESSAGE (as typed by the member)");
  out.push(...String(rec.rawText || (rec.conversationChannelId ? "(See the Discord review post for the conversation transcript.)" : "(no text)")).split("\n").map(l => "  | " + l));
  out.push(eq, `Generated by NKR.bot on ${fmtTime(new Date())}`, "");
  return out.join("\n");
}

export function buildCombinedTxt(records, guildName) {
  const head = [
    "=".repeat(66),
    `ALL VERIFICATION RECORDS — ${guildName}`,
    `Exported ${fmtTime(new Date())} • ${records.length} record(s)`,
    "=".repeat(66),
    "",
    "SUMMARY",
    ...records.map(r => `  ${recordCode(r).padEnd(7)} ${String(STATUS_LABEL[r.status] || r.status).padEnd(18)} @${r.username || r.userId} — ${Object.values(r.fields || {}).join(" | ")}`),
    "",
    ""
  ].join("\n");
  return head + records.map(buildVerificationTxt).join("\n\n");
}

// ============================================================
// Slash command definition (exported so nkr.js can register it)
// ============================================================
export const verifyCommand = new SlashCommandBuilder()
  .setName("verify")
  .setDescription("Open a private verification channel for a server member")
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addUserOption(o => o.setName("account").setDescription("Member to send to verification").setRequired(true));

export const verificationCommand = new SlashCommandBuilder()
  .setName("verification")
  .setDescription("New-member verification system")
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addSubcommand(s =>
    s.setName("setup")
      .setDescription("Quick setup: turn verification on (more options in the dashboard)")
      .addChannelOption(o => o.setName("channel").setDescription("Pending-verification channel").addChannelTypes(ChannelType.GuildText).setRequired(true))
      .addRoleOption(o => o.setName("unverified_role").setDescription("Role given on join (locked to the verification channel)").setRequired(true))
      .addChannelOption(o => o.setName("review_channel").setDescription("Private staff channel where submissions are posted").addChannelTypes(ChannelType.GuildText).setRequired(true))
      .addRoleOption(o => o.setName("verified_role").setDescription("Role given when approved (optional)"))
      .addRoleOption(o => o.setName("staff_role").setDescription("Extra role that may approve / reject (optional)"))
  )
  .addSubcommand(s => s.setName("lock").setDescription("Re-apply the channel lock (hide every other channel from the Unverified role)"))
  .addSubcommand(s => s.setName("status").setDescription("Show the verification settings and queue"))
  .addSubcommand(s => s.setName("post").setDescription("Post the verification format/instructions in the verification channel"))
  .addSubcommand(s =>
    s.setName("lookup").setDescription("Get a member's verification record (.txt and review link)")
      .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
  )
  .addSubcommand(s => s.setName("export").setDescription("Download every verification record of this server as one .txt"))
  .addSubcommand(s =>
    s.setName("approve").setDescription("Verify a member manually (no submission needed)")
      .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
      .addStringOption(o => o.setName("note").setDescription("Note for the record").setMaxLength(300))
  )
  .addSubcommand(s =>
    s.setName("unverify").setDescription("Send a member back to verification")
      .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
  )
  .addSubcommand(s => s.setName("disable").setDescription("Turn verification off (records are kept)"));

// ============================================================
// Runtime
// ============================================================
export function createVerification({
  client, db, getGuildConfig, setGuildConfig, sendLog, sendPublicModMessage, sendModActionDM, formatTemplate
}) {
  const records = db.collection("verifications");
  const queue = db.collection("verifyQueue"); // members who joined and are not verified yet
  const counters = db.collection("counters");
  const bucket = new GridFSBucket(db, { bucketName: "verifications" });

  records.createIndex({ guildId: 1, userId: 1, submittedAt: -1 }).catch(console.error);
  records.createIndex({ guildId: 1, submittedAt: -1 }).catch(console.error);
  queue.createIndex({ guildId: 1, userId: 1 }, { unique: true }).catch(console.error);
  db.collection("verifications.files").createIndex({ "metadata.guildId": 1 }).catch(console.error);

  const approvedMembers = new Set();
  const queueCache = new Map(); // "guild:user" -> state ("awaiting" | "submitted" | "rejected")
  const drafts = new Map();
  const submitting = new Set();
  const noticeCooldown = new Map();
  const qKey = (g, u) => `${g}:${u}`;

  const isOn = cfg => !!(cfg?.verifyEnabled && cfg.verifyChannelId && cfg.verifyUnverifiedRoleId);

  const isStaffMember = m =>
    !!m?.permissions && (
      m.permissions.has(PermissionFlagsBits.Administrator) ||
      m.permissions.has(PermissionFlagsBits.ManageGuild) ||
      m.permissions.has(PermissionFlagsBits.ManageRoles)
    );

  function canReview(interaction, cfg) {
    const p = interaction.memberPermissions;
    if (p?.has(PermissionFlagsBits.ManageRoles) || p?.has(PermissionFlagsBits.Administrator)) return true;
    return !!(cfg.verifyStaffRoleId && interaction.member?.roles?.cache?.has(cfg.verifyStaffRoleId));
  }

  async function nextSeq(guildId) {
    const r = await counters.findOneAndUpdate({ _id: `verify:${guildId}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
    return (r?.value ?? r).seq;
  }

  async function setQueue(guildId, userId, patch) {
    await queue.updateOne({ guildId, userId }, { $set: { guildId, userId, ...patch }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    if (patch.state) queueCache.set(qKey(guildId, userId), patch.state);
  }

  async function dropQueue(guildId, userId) {
    const q = await queue.findOneAndDelete({ guildId, userId }).catch(() => null);
    queueCache.delete(qKey(guildId, userId));
    drafts.delete(qKey(guildId, userId));
    return q?.value ?? q;
  }

  // Is this member still waiting to be verified?
  function isUnverified(member, cfg) {
    if (!member || member.user?.bot || !isOn(cfg) || isStaffMember(member)) return false;
    if (member.roles?.cache?.has(cfg.verifyUnverifiedRoleId)) return true;
    if (queueCache.has(qKey(member.guild.id, member.id))) return true;
    // Joined after verification was switched on but never got the verified role (e.g. bot was offline)
    if (!approvedMembers.has(qKey(member.guild.id, member.id)) && cfg.verifyVerifiedRoleId && cfg.verifyEnabledAt && !member.roles?.cache?.has(cfg.verifyVerifiedRoleId) &&
        member.joinedTimestamp && member.joinedTimestamp > new Date(cfg.verifyEnabledAt).getTime()) return true;
    return false;
  }

  async function tempMessage(channel, content, ms, userId) {
    const m = await channel.send({ content, allowedMentions: { users: userId ? [userId] : [] } }).catch(() => null);
    if (m) setTimeout(() => m.delete().catch(() => {}), ms);
    return m;
  }

  function joinText(cfg, member) {
    const fields = parseFieldConfig(cfg.verifyFields);
    const format = formatTemplateText(fields, cfg.verifyRequireScreenshot !== false);
    const tpl = cfg.verifyJoinMessage || VERIFY_JOIN_DEFAULT;
    const filled = member ? formatTemplate(tpl, member) : tpl.replaceAll("{user}", "new members").replaceAll("{server}", "this server");
    return filled.replaceAll("{format}", format).slice(0, 2000);
  }

  // ---------- Channel lock ----------
  const LOCK_DENY = {
    ViewChannel: false, SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false,
    CreatePrivateThreads: false, AddReactions: false, Connect: false, Speak: false
  };
  const privateTopic = userId => `NKR verification applicant: ${userId}`;
  const privateOwner = channel => /^NKR verification applicant: (\d+)$/.exec(channel.topic || "")?.[1];
  const openingChannels = new Map();
  const VERIFY_ALLOW = { ViewChannel: true, SendMessages: true, AttachFiles: true, ReadMessageHistory: true, EmbedLinks: true, AddReactions: false, CreatePublicThreads: false, CreatePrivateThreads: false };
  const READONLY_ALLOW = { ViewChannel: true, ReadMessageHistory: true, SendMessages: false, AddReactions: false, CreatePublicThreads: false, CreatePrivateThreads: false };
  const LOCKABLE = new Set([
    ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory, ChannelType.GuildAnnouncement,
    ChannelType.GuildForum, ChannelType.GuildStageVoice, ChannelType.GuildMedia
  ]);

  async function lockOne(channel, cfg, readOnly) {
    const roleId = cfg.verifyUnverifiedRoleId;
    if (privateOwner(channel)) return false;
    const want = channel.id === cfg.verifyChannelId ? VERIFY_ALLOW : readOnly.has(channel.id) ? READONLY_ALLOW : LOCK_DENY;
    const cur = channel.permissionOverwrites.cache.get(roleId);
    if (cur) {
      const same = Object.entries(want).every(([k, v]) => v ? cur.allow.has(PermissionFlagsBits[k]) : cur.deny.has(PermissionFlagsBits[k]));
      if (same) return false;
    }
    await channel.permissionOverwrites.edit(roleId, want, { reason: "Verification lock (NKR.bot)" });
    return true;
  }

  async function applyLock(guild, cfg) {
    const me = guild.members.me;
    const problems = [];
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) problems.push("I need the **Manage Roles** permission.");
    if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) problems.push("I need the **Manage Channels** permission.");
    const role = guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
    if (!role) problems.push("The Unverified role no longer exists.");
    else if (!role.editable) problems.push(`My highest role must be **above** ${role} in Server Settings → Roles.`);
    if (cfg.verifyVerifiedRoleId) {
      const vr = guild.roles.cache.get(cfg.verifyVerifiedRoleId);
      if (vr && !vr.editable) problems.push(`My highest role must be **above** ${vr} so I can give it.`);
    }
    if (problems.length && (!role || !me.permissions.has(PermissionFlagsBits.ManageChannels))) return { changed: 0, failed: 0, problems };

    const readOnly = new Set(String(cfg.verifyReadOnlyChannels || "").match(/\d{15,25}/g) || []);
    let changed = 0, failed = 0;
    const failedNames = [];
    for (const ch of guild.channels.cache.values()) {
      if (!LOCKABLE.has(ch.type)) continue;
      try {
        if (await lockOne(ch, cfg, readOnly)) changed++;
      } catch {
        failed++;
        if (failedNames.length < 10) failedNames.push(`#${ch.name}`);
      }
    }
    if (failed) problems.push(`Couldn't update ${failed} channel(s) (I can't see or manage them): ${failedNames.join(", ")}${failed > 10 ? "…" : ""}`);
    return { changed, failed, problems };
  }

  function openPrivateChannel(member, cfg) {
    const key = qKey(member.guild.id, member.id);
    if (openingChannels.has(key)) return openingChannels.get(key);
    const opening = createPrivateChannel(member, cfg).finally(() => openingChannels.delete(key));
    openingChannels.set(key, opening);
    return opening;
  }

  async function createPrivateChannel(member, cfg) {
    const guild = member.guild;
    const topic = privateTopic(member.id);
    const existing = guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.topic === topic);
    if (existing) return existing;

    const permissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks];
    const overwrites = [
      { id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
      { id: client.user.id, type: OverwriteType.Member, allow: permissions },
      { id: member.id, type: OverwriteType.Member, allow: permissions, deny: [PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.CreatePrivateThreads] }
    ];
    if (cfg.verifyStaffRoleId && cfg.verifyStaffRoleId !== guild.id && cfg.verifyStaffRoleId !== cfg.verifyUnverifiedRoleId &&
        guild.roles.cache.has(cfg.verifyStaffRoleId)) {
      overwrites.push({ id: cfg.verifyStaffRoleId, type: OverwriteType.Role, allow: permissions });
    }
    const channel = await guild.channels.create({
      name: `verify-${member.id}`, type: ChannelType.GuildText, topic,
      parent: guild.channels.cache.get(cfg.verifyChannelId)?.parentId ?? undefined,
      permissionOverwrites: overwrites, reason: "Private member verification"
    });
    try {
      await channel.send({
        content: `<@${member.id}>`,
        embeds: [{
          color: 0x5865F2,
          title: "Private verification",
          description: joinText(cfg, member),
          footer: { text: "Only you and the verification team can see this conversation." }
        }],
        components: [reviewButtons("channel")],
        allowedMentions: { users: [member.id] }
      });
    } catch (err) {
      await channel.delete("Verification instructions could not be posted").catch(console.error);
      throw err;
    }
    return channel;
  }

  async function transcriptFiles(channel) {
    const pages = [];
    let before;
    while (true) {
      const page = await channel.messages.fetch({ limit: 100, before, cache: false });
      if (!page.size) break;
      const chronological = [...page.values()].reverse();
      pages.unshift(chronological.map(msg => {
        const files = [...msg.attachments.values()].map(file => `[Attachment: ${file.name}]`);
        return [transcriptMessageHeader(msg), msg.content, ...files].filter(Boolean).join("\n");
      }).join("\n\n"));
      if (page.size < 100) break;
      before = chronological[0].id;
    }
    const files = [];
    let part = "";
    for (const page of pages) {
      if (Buffer.byteLength(part) + Buffer.byteLength(page) > 7 * 1024 * 1024) {
        files.push(part);
        part = "";
      }
      part += (part ? "\n" : "") + page + "\n";
    }
    files.push(part || "(No messages.)\n");
    return files.map((body, index) => ({
      attachment: Buffer.from(body, "utf8"), name: `verification-conversation-${channel.id}-${index + 1}.txt`
    }));
  }

  async function archivePrivateChannel(guild, userId, cfg, reviewMessage, channelId) {
    const channel = guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && privateOwner(ch) === userId && (!channelId || ch.id === channelId));
    if (!channel) return;
    const review = await resolveReviewChannel(guild, cfg);
    if (!review) throw new Error("The staff review channel is unavailable.");
    for (const file of await transcriptFiles(channel)) {
      const payload = {
        content: `Verification conversation for Discord user ${userId}`,
        files: [file], allowedMentions: { parse: [] }
      };
      if (reviewMessage?.channelId === review.id) await reviewMessage.reply(payload);
      else await review.send(payload);
    }
    return channel;
  }

  async function confirmDecision(interaction, content, channel, clearButtons = false) {
    try {
      await interaction.editReply({
        content, allowedMentions: { parse: [] }, ...(clearButtons ? { components: [] } : {})
      });
    } catch (err) {
      console.warn("Verify: could not send decision confirmation:", err.code || "", err.message);
    }
    if (channel) {
      await channel.delete("Verification conversation archived").catch(err => {
        console.warn("Verify: could not close archived channel:", err.code || "", err.message);
      });
    }
  }

  // ---------- Join ----------
  async function onMemberAdd(member, cfg) {
    if (!isOn(cfg) || member.user.bot) return false;
    approvedMembers.delete(qKey(member.guild.id, member.id));
    const role = member.guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
    if (role?.editable) await member.roles.add(role, "Joined — waiting for verification").catch(err => console.error("Verify: add role failed:", err.message));

    await setQueue(member.guild.id, member.id, { state: "awaiting", joinedAt: new Date(member.joinedTimestamp || Date.now()) })
      .catch(err => console.error("Verify: could not save join queue entry:", err.message));
    await openPrivateChannel(member, cfg).catch(err => {
      console.error(`Verify: automatic private channel creation failed in guild ${member.guild.id} for member ${member.id}:`, err.code || "", err.message);
    });
    return true;
  }

  async function onMemberRemove(member) {
    approvedMembers.delete(qKey(member.guild.id, member.id));
    const q = await dropQueue(member.guild.id, member.id);
    if (q?.joinMessageId) {
      const cfg = await getGuildConfig(member.guild.id);
      const ch = member.guild.channels.cache.get(cfg.verifyChannelId);
      ch?.messages?.delete(q.joinMessageId).catch(() => {});
    }
    const r = await records.findOneAndUpdate(
      { guildId: member.guild.id, userId: member.id, status: "pending" },
      { $set: { status: "left" }, $push: { history: { at: new Date(), text: "Member left the server before review" } } },
      { returnDocument: "after" }
    ).catch(() => null);
    const rec = r?.value ?? r;
    const reviewMessage = rec?.reviewChannelId && rec.reviewMessageId
      ? await fetchMessage(rec.reviewChannelId, rec.reviewMessageId)
      : null;
    if (reviewMessage) await reviewMessage.edit({ embeds: [reviewEmbed(rec, reviewMessage.embeds[0]?.image?.url)], components: [] }).catch(() => {});
  }

  // ---------- New channel: lock it right away ----------
  async function onChannelCreate(channel) {
    if (!channel.guild || !LOCKABLE.has(channel.type)) return;
    const cfg = await getGuildConfig(channel.guild.id);
    if (!isOn(cfg) || cfg.verifyAutoLock === false) return;
    const readOnly = new Set(String(cfg.verifyReadOnlyChannels || "").match(/\d{15,25}/g) || []);
    await lockOne(channel, cfg, readOnly).catch(err => console.error("Verify: lock new channel failed:", err.message));
  }

  // ---------- Messages ----------
  async function downloadShots(message) {
    const out = [];
    for (const a of message.attachments.values()) {
      if (out.length >= MAX_SHOTS) break;
      const isImg = a.contentType?.startsWith("image/") || /\.(png|jpe?g|webp|gif|heic|bmp)$/i.test(a.name || "");
      if (!isImg || a.size > MAX_SHOT_BYTES) continue;
      try {
        const res = await fetch(a.url);
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        out.push({ buf, name: a.name || "screenshot.png", contentType: a.contentType || "image/png", size: buf.length, originalUrl: a.url });
      } catch (err) {
        console.error("Verify: screenshot download failed:", err.message);
      }
    }
    return out;
  }

  // Resolve <@123> mentions so the record says who was meant
  function resolveMentions(text, message) {
    return String(text || "")
      .replace(/<@!?(\d+)>/g, (m, id) => {
        const u = message.mentions?.users?.get(id) || client.users.cache.get(id);
        return u ? `@${u.username} (ID ${id})` : `<@${id}>`;
      })
      .replace(/<@&(\d+)>/g, (m, id) => `@${message.guild?.roles?.cache?.get(id)?.name || id}`)
      .replace(/<#(\d+)>/g, (m, id) => `#${message.guild?.channels?.cache?.get(id)?.name || id}`);
  }

  // Returns true when the message was fully handled (caller should stop: no XP, no AI, no automod)
  async function onMessage(message, cfg) {
    if (!message.guild || message.author.bot || !isOn(cfg)) return false;
    const member = message.member;
    const owner = privateOwner(message.channel);
    if (owner && owner !== message.author.id) return true;
    if (!isUnverified(member, cfg)) return !!owner;
    const inVerifyChannel = owner === message.author.id;
    if (message.channel.id === cfg.verifyChannelId) {
      if (cfg.verifyDeleteSubmissions !== false) await message.delete().catch(() => {});
      const channel = await openPrivateChannel(member, cfg).catch(err => {
        console.error("Verify: private channel creation failed:", err.message);
        return null;
      });
      const text = channel ? `Use your private channel <#${channel.id}> for verification.` : "Your private verification channel could not be opened. Please contact staff.";
      await tempMessage(message.channel, `${message.author}, ${text}`, 12000, message.author.id);
      return true;
    }

    // ---- Safety net: unverified member talking somewhere else -> delete ----
    if (!inVerifyChannel) {
      await message.delete().catch(() => {});
      const key = qKey(message.guild.id, message.author.id);
      const now = Date.now();
      if (now - (noticeCooldown.get(key) || 0) > 30000) {
        noticeCooldown.set(key, now);
        await tempMessage(message.channel, `${message.author}, you have to verify first in <#${cfg.verifyChannelId}> before you can chat here.`, 8000, message.author.id);
      }
      // make sure the role is on (it may have been removed by someone / failed on join)
      const role = message.guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
      if (role?.editable && !member.roles.cache.has(role.id)) await member.roles.add(role, "Verification safety net").catch(() => {});
      if (!queueCache.has(key)) await setQueue(message.guild.id, message.author.id, { state: "awaiting", joinedAt: new Date(member.joinedTimestamp || Date.now()) });
      return true;
    }

    // ---- In the verification channel ----
    const key = qKey(message.guild.id, message.author.id);

    if (submitting.has(key)) return true;
    const pending = await records.findOne({ guildId: message.guild.id, userId: message.author.id, status: "pending" });
    if (pending) {
      await tempMessage(message.channel, `${message.author}, your verification (**${recordCode(pending)}**) is already waiting for staff review. Please be patient.`, 12000, message.author.id);
      return true;
    }

    const fieldsCfg = parseFieldConfig(cfg.verifyFields);
    const requireShot = cfg.verifyRequireScreenshot !== false;

    // Merge with what they sent before (text and screenshot can come in separate messages)
    const shots = await downloadShots(message);
    if (submitting.has(key) || queueCache.get(key) === "submitted") return true;
    let draft = drafts.get(key);
    if (draft && Date.now() - draft.at > DRAFT_TTL_MS) draft = null;
    draft = draft || { fields: {}, shots: [], at: Date.now() };

    const text = resolveMentions(message.content, message);
    const parsed = parseSubmission(text, fieldsCfg);

    if (!Object.keys(parsed).length && !shots.length) {
      // Just chatting / asking something in the verification channel — leave it, show the format once in a while
      const now = Date.now();
      if (now - (noticeCooldown.get(key) || 0) > 60000) {
        noticeCooldown.set(key, now);
        await tempMessage(message.channel, `${message.author}, to get verified send this format${requireShot ? " **with your screenshot attached**" : ""}:\n\`\`\`\n${formatTemplateText(fieldsCfg, requireShot)}\n\`\`\``, 30000, message.author.id);
      }
      return true;
    }

    Object.assign(draft.fields, parsed);
    draft.shots.push(...shots.slice(0, MAX_SHOTS - draft.shots.length));
    draft.at = Date.now();

    const missing = fieldsCfg.filter(f => !draft.fields[f.label]).map(f => f.label);
    if (requireShot && !draft.shots.length) missing.push("Screenshot (attach an image)");

    if (missing.length) {
      drafts.set(key, draft);
      const got = Object.entries(draft.fields).map(([k, v]) => `✅ ${k}: ${v}`).concat(draft.shots.length ? [`✅ Screenshot (${draft.shots.length})`] : []);
      await tempMessage(
        message.channel,
        `${message.author}, almost done! I saved what you sent.\n${got.join("\n")}\n**Still missing:**\n${missing.map(m => `❌ ${m}`).join("\n")}\n` +
        `Send just the missing part${missing.some(m => m.startsWith("Screenshot")) ? " (you can send the screenshot on its own)" : ` (e.g. \`${missing[0]}: ...\`)`}.`,
        45000,
        message.author.id
      );
      if (queueCache.get(key) !== "submitted") await setQueue(message.guild.id, message.author.id, { state: "awaiting" });
      return true;
    }

    // ---- Complete: save it ----
    submitting.add(key);
    drafts.delete(key);
    try {
      const rec = await saveSubmission(message, member, cfg, draft);
      await tempMessage(message.channel, `✅ ${message.author}, thanks! Your details were submitted (**${recordCode(rec)}**). A staff member will review them soon — you'll get a DM when you're verified.`, 20000, message.author.id);
      message.author.send({
        embeds: [{
          color: 0x5865f2,
          title: `Verification submitted — ${message.guild.name}`,
          description: "Your details were received and are waiting for staff review. You'll get another DM when it's done.",
          fields: Object.entries(rec.fields).map(([k, v]) => ({ name: k, value: String(v).slice(0, 1024), inline: true })),
          footer: { text: `Record ${recordCode(rec)}` },
          timestamp: new Date()
        }]
      }).catch(() => {});
    } catch (err) {
      console.error("Verify: save failed:", err);
      drafts.set(key, draft);
      await tempMessage(message.channel, `⚠️ ${message.author}, something went wrong saving your verification. Please try again in a minute.`, 15000, message.author.id);
      await sendLog(client, `⚠️ Verification save failed in ${message.guild.name}: ${err.message}`);
    } finally {
      submitting.delete(key);
    }
    return true;
  }

  async function readShot(fileId) {
    const chunks = [];
    for await (const c of bucket.openDownloadStream(fileId)) chunks.push(c);
    return Buffer.concat(chunks);
  }

  async function saveSubmission(message, member, cfg, draft) {
    const guild = message.guild;
    const user = message.author;
    const seq = await nextSeq(guild.id);
    const rec = {
      _id: new ObjectId(),
      seq,
      guildId: guild.id,
      guildName: guild.name,
      userId: user.id,
      username: user.username,
      displayName: member?.displayName || user.globalName || user.username,
      avatarUrl: user.displayAvatarURL({ size: 256 }),
      accountCreatedAt: user.createdAt,
      joinedAt: member?.joinedAt || null,
      submittedAt: new Date(),
      fields: { ...draft.fields },
      conversationChannelId: message.channel.id,
      status: "pending",
      history: [{ at: new Date(), text: "Submitted in the verification channel" }]
    };

    const reviewCh = await resolveReviewChannel(guild, cfg);
    if (!reviewCh) {
      throw new Error("Set a private staff review channel before accepting verification submissions.");
    }

    const files = draft.shots.map((shot, index) => ({
      attachment: shot.buf,
      name: screenshotFileName(rec, index, shot.name)
    }));
    const firstShot = files.length ? `attachment://${files[0].name}` : null;
    const sent = await reviewCh.send({
      content: cfg.verifyStaffRoleId ? `<@&${cfg.verifyStaffRoleId}> new verification request` : undefined,
      embeds: [reviewEmbed(rec, firstShot)],
      files,
      components: [reviewButtons(rec._id.toString())],
      allowedMentions: { roles: cfg.verifyStaffRoleId ? [cfg.verifyStaffRoleId] : [] }
    });
    rec.reviewChannelId = reviewCh.id;
    rec.reviewMessageId = sent.id;
    try {
      await records.insertOne(rec);
    } catch (err) {
      await sent.delete().catch(cleanupErr => console.error("Verify: review post cleanup failed:", cleanupErr.message));
      throw err;
    }
    await setQueue(guild.id, user.id, { state: "submitted" })
      .catch(err => console.error("Verify: queue update failed:", err.message));
    return rec;
  }

  async function saveToDisk(rec) {
    if (!SAVE_DIR) return;
    const dir = path.join(SAVE_DIR, rec.guildId, `${recordCode(rec)}_${String(rec.username).replace(/[^\w-]+/g, "_")}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, txtFileName(rec)), buildVerificationTxt(rec), "utf8");
  }

  async function resolveReviewChannel(guild, cfg) {
    const id = cfg.verifyReviewChannelId;
    if (!id) return null;
    const ch = await client.channels.fetch(id).catch(() => null);
    if (!ch?.isTextBased() || ch.guildId !== guild.id || ch.id === cfg.verifyChannelId || privateOwner(ch)) return null;
    if (ch.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) return null;
    const unverified = guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
    if (unverified && ch.permissionsFor(unverified)?.has(PermissionFlagsBits.ViewChannel)) return null;
    return ch;
  }

  async function fetchMessage(channelId, messageId) {
    const ch = await client.channels.fetch(channelId).catch(() => null);
    return ch?.isTextBased() ? ch.messages.fetch(messageId).catch(() => null) : null;
  }

  const STATUS_COLOR = { pending: 0xF1C40F, approved: 0x2ECC71, rejected: 0xE74C3C, kicked: 0x992D22, left: 0x95A5A6 };

  function reviewEmbed(rec, imageUrl) {
    const fields = [
      { name: "Member", value: `<@${rec.userId}> (@${rec.username})`, inline: true },
      { name: "User ID", value: rec.userId, inline: true },
      { name: "Account age", value: ageString(rec.accountCreatedAt, rec.submittedAt), inline: true },
      ...Object.entries(rec.fields || {}).map(([k, v]) => ({ name: k, value: String(v).slice(0, 1024) || "—", inline: true })),
      { name: "Status", value: STATUS_LABEL[rec.status] || rec.status, inline: false }
    ];
    if (rec.status === "pending" && rec.conversationChannelId) fields.push({ name: "Private conversation", value: `<#${rec.conversationChannelId}>` });
    if (rec.reviewedByTag) fields.push({ name: "Reviewed by", value: `<@${rec.reviewedById}> • <t:${Math.floor(new Date(rec.reviewedAt).getTime() / 1000)}:R>`, inline: true });
    if (rec.reviewReason) fields.push({ name: "Reason / note", value: String(rec.reviewReason).slice(0, 1024), inline: true });
    if (rec.screenshots?.length > 1) fields.push({ name: "Screenshots", value: `${rec.screenshots.length} attached`, inline: true });
    return {
      color: STATUS_COLOR[rec.status] ?? 0x5865f2,
      title: `🛂 Verification ${recordCode(rec)} — ${rec.displayName || rec.username}`,
      thumbnail: rec.avatarUrl ? { url: rec.avatarUrl } : undefined,
      fields,
      image: imageUrl ? { url: imageUrl } : undefined,
      footer: { text: `User ID: ${rec.userId} • ${rec.guildName}` },
      timestamp: new Date(rec.submittedAt)
    };
  }

  function reviewButtons(id) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vf:approve:${id}`).setLabel("Approve").setEmoji("✅").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`vf:reject:${id}`).setLabel("Reject").setEmoji("✖️").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`vf:kick:${id}`).setLabel("Reject + Kick").setEmoji("👢").setStyle(ButtonStyle.Secondary)
    );
  }

  // ---------- Approve / reject ----------
  function canAssignApprovalRole(interaction, cfg, role) {
    const actor = interaction.member;
    return role?.editable && !role.managed && role.id !== interaction.guild.id &&
      role.id !== cfg.verifyUnverifiedRoleId && interaction.memberPermissions.has(PermissionFlagsBits.ManageRoles) &&
      (actor.id === interaction.guild.ownerId || actor.roles.highest.comparePositionTo(role) > 0) &&
      interaction.memberPermissions.has(role.permissions);
  }

  async function approveMember(guild, member, cfg, byUser, extraRole) {
    const given = [];
    const problems = [];
    const unv = guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
    if (unv && member.roles.cache.has(unv.id)) {
      await member.roles.remove(unv, `Verified by ${byUser.tag}`).catch(e => problems.push(`remove ${unv.name}: ${e.message}`));
    }
    for (const rid of new Set([cfg.verifyVerifiedRoleId, cfg.autoRoleId, extraRole?.id].filter(Boolean))) {
      const r = guild.roles.cache.get(rid);
      if (!r) continue;
      if (!r.editable) { problems.push(`can't give @${r.name} (my role is below it)`); continue; }
      await member.roles.add(r, `Verified by ${byUser.tag}`).then(() => given.push(`@${r.name}`)).catch(e => problems.push(`give @${r.name}: ${e.message}`));
    }
    return { given, problems };
  }

  async function finishApproval(guild, member, cfg, rec, byUser, extraRole) {
    const { given, problems } = await approveMember(guild, member, cfg, byUser, extraRole);
    approvedMembers.add(qKey(guild.id, member.id));

    const nameField = Object.keys(rec?.fields || {}).find(k => /name/i.test(k));
    if (cfg.verifySetNickname && nameField && member.manageable) {
      await member.setNickname(String(rec.fields[nameField]).slice(0, 32), "Verified — nickname from Full Name").catch(e => problems.push(`nickname: ${e.message}`));
    }

    const q = await dropQueue(guild.id, member.id);
    if (q?.joinMessageId) guild.channels.cache.get(cfg.verifyChannelId)?.messages?.delete(q.joinMessageId).catch(() => {});

    // Optionally send the normal welcome message now instead of on join
    if (cfg.verifyWelcomeAfterApproval && cfg.welcomeEnabled && cfg.welcomeChannelId) {
      const wch = guild.channels.cache.get(cfg.welcomeChannelId);
      if (wch?.isTextBased()) await wch.send({ content: formatTemplate(cfg.welcomeMessage, member), allowedMentions: { users: [member.id] } }).catch(() => {});
    }

    member.send({
      embeds: [{
        color: 0x2ECC71,
        title: `✅ You're verified in ${guild.name}!`,
        description: "You now have access to the server. Welcome!",
        timestamp: new Date()
      }]
    }).catch(() => {});

    return { given, problems };
  }

  async function updateReviewMessage(rec, interactionMessage) {
    const msg = interactionMessage || (rec.reviewChannelId && rec.reviewMessageId ? await fetchMessage(rec.reviewChannelId, rec.reviewMessageId) : null);
    if (!msg) return;
    const img = msg.embeds?.[0]?.image?.url || null;
    await msg.edit({ embeds: [reviewEmbed(rec, img)], components: [] }).catch(() => {});
    if (!rec.conversationChannelId) {
      await msg.reply({
        files: [{ attachment: Buffer.from(buildVerificationTxt(rec), "utf8"), name: txtFileName(rec) }],
        allowedMentions: { parse: [] }
      }).catch(() => {});
    }
    return msg;
  }

  async function decide(interaction, rec, action, reason, extraRole) {
    const guild = interaction.guild;
    const cfg = await getGuildConfig(guild.id);
    const status = action === "approve" ? "approved" : action === "kick" ? "kicked" : "rejected";

    // Atomic: only one staff member can decide
    const r = await records.findOneAndUpdate(
      { _id: rec._id, status: "pending" },
      {
        $set: { status, reviewedById: interaction.user.id, reviewedByTag: interaction.user.tag, reviewedAt: new Date(), reviewReason: reason || null },
        $push: { history: { at: new Date(), text: `${STATUS_LABEL[status]} by ${interaction.user.tag}${reason ? ` — ${reason}` : ""}` } }
      },
      { returnDocument: "after" }
    );
    const updated = r?.value ?? r;
    if (!updated) return interaction.editReply("This request was already handled by someone else.");

    const member = await guild.members.fetch(updated.userId).catch(() => null);
    let resultText = "";
    let closeConversation = action === "approve";

    if (action === "approve") {
      if (!member) {
        resultText = "Saved as approved, but the member is no longer in the server.";
      } else {
        const { given, problems } = await finishApproval(guild, member, cfg, updated, interaction.user, extraRole);
        if (given.length) await records.updateOne({ _id: updated._id }, { $set: { rolesGiven: given } });
        updated.rolesGiven = given;
        resultText = `✅ <@${updated.userId}> is verified.${given.length ? ` Gave ${given.join(", ")}.` : ""}${problems.length ? `\n⚠️ ${problems.join("; ")}` : ""}`;
      }
      await sendLog(client, `🛂 ${interaction.user.tag} approved ${updated.username} (${recordCode(updated)}) in ${guild.name}`);
    } else {
      await setQueue(guild.id, updated.userId, { state: "rejected" });
      const why = reason || "Your details could not be verified.";
      if (action === "kick" && member) {
        await sendModActionDM(client, guild, updated.userId, "Kicked: verification rejected", why);
        const kicked = member.kickable ? await member.kick(`Verification rejected by ${interaction.user.tag}: ${why}`).then(() => true).catch(() => false) : false;
        if (kicked) {
          closeConversation = true;
          await sendPublicModMessage(client, guild.id, "Verification rejected + kicked", member.user, interaction.user, why, { color: 0x992D22 });
          resultText = `👢 Rejected and kicked <@${updated.userId}>.`;
        } else {
          resultText = `✖️ Rejected, but I couldn't kick <@${updated.userId}> (my role is below theirs?).`;
        }
      } else {
        member?.send({
          embeds: [{
            color: 0xE74C3C,
            title: `Verification not accepted — ${guild.name}`,
            description: `**Reason:** ${why}\n\nYou can submit again in your private verification channel with the correct details.`,
            timestamp: new Date()
          }]
        }).catch(() => {});
        resultText = `✖️ Rejected <@${updated.userId}>. They were told the reason and can submit again.`;
      }
      await sendLog(client, `🛂 ${interaction.user.tag} ${status} ${updated.username} (${recordCode(updated)}) in ${guild.name}`);
    }

    const reviewMessage = await updateReviewMessage(updated, interaction.message?.id === updated.reviewMessageId ? interaction.message : null);
    let archivedChannel;
    if (updated.conversationChannelId) {
      archivedChannel = await archivePrivateChannel(guild, updated.userId, cfg, reviewMessage, updated.conversationChannelId).catch(err => {
        console.error("Verify: conversation archive failed:", err.message);
        resultText += "\n⚠️ The transcript could not be posted. The private channel was kept.";
      });
    }
    await saveToDisk(updated).catch(() => {});
    return confirmDecision(interaction, resultText, closeConversation ? archivedChannel : null,
      interaction.isRoleSelectMenu() || interaction.customId?.startsWith("vf:skiprole:"));
  }

  // Buttons + reject-reason modal. Returns true when handled.
  async function handleComponent(interaction) {
    const [, action, target] = interaction.customId.split(":");
    if (!interaction.guild) return false;
    const cfg = await getGuildConfig(interaction.guild.id);
    if (action === "open" && interaction.isButton()) {
      if (!isOn(cfg) || interaction.channelId !== cfg.verifyChannelId) {
        await interaction.reply({ content: "This verification panel is no longer active.", flags: 64 });
        return true;
      }
      if (!isUnverified(interaction.member, cfg)) {
        await interaction.reply({ content: "You do not have a pending verification.", flags: 64 });
        return true;
      }

      await interaction.deferReply({ flags: 64 });
      const channel = await openPrivateChannel(interaction.member, cfg).catch(err => {
        console.error("Verify button: private channel creation failed:", err.message);
        return null;
      });
      await interaction.editReply(channel
        ? `Open your private verification channel: <#${channel.id}>.`
        : "I couldn't open your private verification channel. Please contact the verification team.");
      return true;
    }

    if (!canReview(interaction, cfg)) {
      await interaction.reply({ content: "❌ Only staff (Manage Roles or the verification staff role) can do this.", flags: 64 });
      return true;
    }
    let rec;
    if (target === "channel" && interaction.isButton() && ["approve", "reject", "kick"].includes(action)) {
      const userId = privateOwner(interaction.channel || {});
      if (userId) {
        rec = await records.findOne({
          guildId: interaction.guild.id, conversationChannelId: interaction.channelId, userId, status: "pending"
        });
      }
      if (!rec) {
        await interaction.reply({ content: "There is no pending submission in this channel yet.", flags: 64 });
        return true;
      }
    } else {
      if (!ObjectId.isValid(target)) return false;
      rec = await records.findOne({ _id: new ObjectId(target), guildId: interaction.guild.id });
      if (!rec) {
        await interaction.reply({ content: "❌ That record no longer exists.", flags: 64 });
        return true;
      }
    }
    const id = rec._id.toString();
    if (rec.status !== "pending") {
      await interaction.reply({ content: `This request was already handled (${STATUS_LABEL[rec.status]}).`, flags: 64 });
      return true;
    }

    if (interaction.isButton() && (action === "reject" || action === "kick")) {
      const modal = new ModalBuilder()
        .setCustomId(`vf:${action}m:${id}`)
        .setTitle(action === "kick" ? "Reject + kick — reason" : "Reject — reason")
        .addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId("reason").setLabel("Reason (sent to the member)").setStyle(TextInputStyle.Paragraph)
            .setRequired(false).setMaxLength(400).setPlaceholder("e.g. Screenshot is unclear, please send a full screenshot of your stats")
        ));
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.isButton() && action === "approve") {
      const components = [];
      if (interaction.memberPermissions.has(PermissionFlagsBits.ManageRoles)) {
        components.push(new ActionRowBuilder().addComponents(
          new RoleSelectMenuBuilder().setCustomId(`vf:role:${id}`).setPlaceholder("Choose an optional role and approve")
        ));
      }
      components.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`vf:skiprole:${id}`).setLabel("Approve without an extra role").setStyle(ButtonStyle.Success)
      ));
      await interaction.reply({ content: "Approve this verification with or without an extra role.", components, flags: 64 });
      return true;
    }

    if (interaction.isRoleSelectMenu() && action === "role") {
      const role = interaction.roles.first();
      if (!canAssignApprovalRole(interaction, cfg, role)) {
        await interaction.reply({ content: "You can only assign a role below both your highest role and the bot’s, with permissions you already have.", flags: 64 });
        return true;
      }
      await interaction.deferUpdate();
      await decide(interaction, rec, "approve", null, role);
    } else if (interaction.isButton() && action === "skiprole") {
      await interaction.deferUpdate();
      await decide(interaction, rec, "approve", null);
    } else if (interaction.isModalSubmit() && ["rejectm", "kickm"].includes(action)) {
      await interaction.deferReply({ flags: 64 });
      const reason = interaction.fields.getTextInputValue("reason")?.trim() || null;
      await decide(interaction, rec, action === "kickm" ? "kick" : "reject", reason);
    }
    return true;
  }

  // ---------- /verification ----------
  async function handleCommand(interaction) {
    const isVerifyCommand = interaction.commandName === "verify";
    const sub = isVerifyCommand ? "unverify" : interaction.options.getSubcommand();
    const guild = interaction.guild;
    let cfg = await getGuildConfig(guild.id);

    const needManageGuild = ["setup", "disable", "lock", "export"];
    if (needManageGuild.includes(sub) && !interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: "❌ You need the Manage Server permission for this.", flags: 64 });
    }
    if (!needManageGuild.includes(sub) && !canReview(interaction, cfg)) {
      return interaction.reply({ content: "❌ Only staff (Manage Roles or the verification staff role) can use this.", flags: 64 });
    }

    if (sub === "setup") {
      const ch = interaction.options.getChannel("channel");
      const unv = interaction.options.getRole("unverified_role");
      const review = interaction.options.getChannel("review_channel");
      const ver = interaction.options.getRole("verified_role");
      const staff = interaction.options.getRole("staff_role");
      if (unv.id === guild.id || ver?.id === guild.id) return interaction.reply({ content: "❌ @everyone can't be used here. Create a separate role.", flags: 64 });
      if (unv.managed || ver?.managed) return interaction.reply({ content: "❌ That role belongs to a bot/integration. Pick a normal role.", flags: 64 });
      if (review.id === ch.id || review.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) {
        return interaction.reply({ content: "Choose a staff review channel that is hidden from @everyone.", flags: 64 });
      }
      if (staff && [guild.id, unv.id, ver?.id].includes(staff.id)) return interaction.reply({ content: "Choose a separate staff role.", flags: 64 });
      if (ver && ver.id === unv.id) return interaction.reply({ content: "❌ The Verified and Unverified roles must be different.", flags: 64 });

      await interaction.deferReply({ flags: 64 });
      const patch = {
        verifyEnabled: true,
        verifyChannelId: ch.id,
        verifyUnverifiedRoleId: unv.id,
        verifyReviewChannelId: review.id,
        ...(ver ? { verifyVerifiedRoleId: ver.id } : {}),
        ...(staff ? { verifyStaffRoleId: staff.id } : {}),
        ...(cfg.verifyEnabledAt ? {} : { verifyEnabledAt: new Date() })
      };
      await setGuildConfig(guild.id, patch);
      cfg = await getGuildConfig(guild.id);
      const lock = cfg.verifyAutoLock !== false ? await applyLock(guild, cfg) : { changed: 0, problems: ["Auto-lock is off in the dashboard."] };
      return interaction.editReply(
        `✅ Verification is **on**.\n• Verification channel: <#${ch.id}>\n• Unverified role: ${unv}\n• Review channel: <#${review.id}>` +
        (ver ? `\n• Verified role: ${ver}` : "") + (staff ? `\n• Staff role: ${staff}` : "") +
        `\n• Channel lock: updated ${lock.changed} channel(s).` +
        (lock.problems.length ? `\n\n⚠️ ${lock.problems.join("\n⚠️ ")}` : "") +
        `\n\nExisting members are not affected. New members must verify. Change the format, messages and extra options in the dashboard (🛂 Member verification). Tip: run \`/verification post\` to put the instructions in the channel.`
      );
    }

    if (sub === "disable") {
      await setGuildConfig(guild.id, { verifyEnabled: false });
      return interaction.reply({ content: "Verification is **off**. New members won't get the Unverified role. Records are kept. (Channel permissions were left as they are; members who still have the Unverified role keep it until you remove it.)", flags: 64 });
    }

    if (!isOn(cfg) && !["lookup", "export"].includes(sub)) {
      return interaction.reply({ content: "❌ Verification isn't set up. Run `/verification setup` first (or set it up in the dashboard).", flags: 64 });
    }

    if (sub === "lock") {
      await interaction.deferReply({ flags: 64 });
      const lock = await applyLock(guild, cfg);
      return interaction.editReply(`🔒 Lock applied. Updated ${lock.changed} channel(s).${lock.problems.length ? `\n⚠️ ${lock.problems.join("\n⚠️ ")}` : " Everything looks good."}`);
    }

    if (sub === "status") {
      const [awaiting, pendingCount, approved, rejected] = await Promise.all([
        queue.countDocuments({ guildId: guild.id, state: "awaiting" }),
        records.countDocuments({ guildId: guild.id, status: "pending" }),
        records.countDocuments({ guildId: guild.id, status: "approved" }),
        records.countDocuments({ guildId: guild.id, status: { $in: ["rejected", "kicked"] } })
      ]);
      const role = id => (id ? `<@&${id}>` : "—");
      const chan = id => (id ? `<#${id}>` : "—");
      return interaction.reply({
        embeds: [{
          color: 0x5865f2,
          title: "🛂 Verification status",
          fields: [
            { name: "Verification channel", value: chan(cfg.verifyChannelId), inline: true },
            { name: "Review channel", value: chan(cfg.verifyReviewChannelId), inline: true },
            { name: "Unverified role", value: role(cfg.verifyUnverifiedRoleId), inline: true },
            { name: "Verified role", value: role(cfg.verifyVerifiedRoleId), inline: true },
            { name: "Staff role", value: role(cfg.verifyStaffRoleId), inline: true },
            { name: "Auto-kick", value: cfg.verifyKickAfterHours > 0 ? `after ${cfg.verifyKickAfterHours}h without submitting` : "off", inline: true },
            { name: "Waiting to submit", value: String(awaiting), inline: true },
            { name: "Waiting for review", value: String(pendingCount), inline: true },
            { name: "Approved / rejected", value: `${approved} / ${rejected}`, inline: true },
            { name: "Format", value: "```\n" + formatTemplateText(parseFieldConfig(cfg.verifyFields), cfg.verifyRequireScreenshot !== false) + "\n```" }
          ]
        }],
        flags: 64
      });
    }

    if (sub === "post") {
      const ch = guild.channels.cache.get(cfg.verifyChannelId);
      if (!ch?.isTextBased()) return interaction.reply({ content: "❌ The verification channel no longer exists.", flags: 64 });
      await ch.send({
        embeds: [{
          color: 0x5865f2,
          title: `How to get verified in ${guild.name}`,
          description: "Click **Verify** to open your private channel. Share your details and screenshots there so staff can review them.",
          footer: { text: guild.name }
        }],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId("vf:open").setLabel("Verify").setStyle(ButtonStyle.Primary)
        )]
      });
      return interaction.reply({ content: `✅ Posted in <#${ch.id}>. You can pin it.`, flags: 64 });
    }

    if (sub === "lookup") {
      const user = interaction.options.getUser("user");
      const recs = await records.find({ guildId: guild.id, userId: user.id }).sort({ submittedAt: -1 }).limit(5).toArray();
      if (!recs.length) {
        const q = await queue.findOne({ guildId: guild.id, userId: user.id });
        return interaction.reply({ content: `No verification records for **${user.tag}**.${q ? ` They are in the queue (${q.state}).` : ""}`, flags: 64 });
      }
      await interaction.deferReply({ flags: 64 });
      const latest = recs[0];
      const files = [{ attachment: Buffer.from(buildVerificationTxt(latest), "utf8"), name: txtFileName(latest) }];
      for (const s of latest.screenshots || []) {
        if (!s.fileId) continue;
        const buf = await readShot(s.fileId).catch(() => null);
        if (buf) files.push({ attachment: buf, name: s.savedName });
      }
      const reviewLink = latest.reviewChannelId && latest.reviewMessageId
        ? `\n[Open Discord review message](https://discord.com/channels/${latest.guildId}/${latest.reviewChannelId}/${latest.reviewMessageId})`
        : "";
      const older = recs.slice(1).map(r => `${recordCode(r)} — ${STATUS_LABEL[r.status]} — ${fmtTime(r.submittedAt)}`).join("\n");
      return interaction.editReply({
        content: `Latest record for **${user.tag}**: **${recordCode(latest)}** (${STATUS_LABEL[latest.status]})${reviewLink}${older ? `\nOlder:\n${older}` : ""}`,
        files
      });
    }

    if (sub === "export") {
      await interaction.deferReply({ flags: 64 });
      const all = await records.find({ guildId: guild.id }).sort({ seq: 1 }).limit(5000).toArray();
      if (!all.length) return interaction.editReply("No verification records yet.");
      const body = buildCombinedTxt(all, guild.name);
      const buf = Buffer.from(body, "utf8");
      if (buf.length > 8 * 1024 * 1024) return interaction.editReply("The export is too big for Discord. Download it from the dashboard instead.");
      return interaction.editReply({
        content: `📄 ${all.length} verification record(s). Screenshots: use \`/verification lookup\` or the dashboard.`,
        files: [{ attachment: buf, name: `verifications-${guild.name.replace(/[^\w-]+/g, "_").slice(0, 40)}-${new Date().toISOString().slice(0, 10)}.txt` }]
      });
    }

    if (sub === "approve") {
      const user = interaction.options.getUser("user");
      const note = interaction.options.getString("note") || "Manually verified";
      const member = await guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: "❌ That user isn't in this server.", flags: 64 });
      await interaction.deferReply({ flags: 64 });

      // If they have a pending submission, approve that one; otherwise create a manual record
      let rec = await records.findOne({ guildId: guild.id, userId: user.id, status: "pending" });
      if (rec) {
        return decide(interaction, rec, "approve", note);
      }
      rec = {
        _id: new ObjectId(),
        seq: await nextSeq(guild.id),
        guildId: guild.id, guildName: guild.name, userId: user.id, username: user.username,
        displayName: member.displayName, avatarUrl: user.displayAvatarURL({ size: 256 }),
        accountCreatedAt: user.createdAt, joinedAt: member.joinedAt, submittedAt: new Date(),
        fields: {}, rawText: "(manual verification — no submission)", screenshots: [],
        status: "approved", reviewedById: interaction.user.id, reviewedByTag: interaction.user.tag, reviewedAt: new Date(), reviewReason: note,
        history: [{ at: new Date(), text: `Manually verified by ${interaction.user.tag}` }]
      };
      const { given, problems } = await finishApproval(guild, member, cfg, rec, interaction.user);
      rec.rolesGiven = given;
      await records.insertOne(rec);
      const archivedChannel = await archivePrivateChannel(guild, user.id, cfg, null)
        .catch(err => problems.push(`conversation archive: ${err.message}`));
      await saveToDisk(rec).catch(err => console.error("Verify: disk save failed:", err.message));
      return confirmDecision(interaction, `✅ ${user} is verified (${recordCode(rec)}).${given.length ? ` Gave ${given.join(", ")}.` : ""}${problems.length ? `\n⚠️ ${problems.join("; ")}` : ""}`, archivedChannel);
    }

    if (sub === "unverify") {
      const user = interaction.options.getUser(isVerifyCommand ? "account" : "user", true);
      await interaction.deferReply({ flags: 64 });
      const member = await guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.editReply("That account is not in this server.");
      if (member.user.bot || isStaffMember(member) || (cfg.verifyStaffRoleId && member.roles.cache.has(cfg.verifyStaffRoleId))) {
        return interaction.editReply("Choose a server member who is not a bot or verification staff.");
      }

      const unverified = guild.roles.cache.get(cfg.verifyUnverifiedRoleId);
      if (!unverified?.editable || !member.manageable) return interaction.editReply("I can't assign the Unverified role to that member. Check my role position.");

      const pending = await records.findOne({ guildId: guild.id, userId: user.id, status: "pending" });
      if (!pending) {
        if (cfg.verifyVerifiedRoleId && member.roles.cache.has(cfg.verifyVerifiedRoleId)) {
          const verified = guild.roles.cache.get(cfg.verifyVerifiedRoleId);
          if (!verified?.editable) return interaction.editReply("I can't remove that member's Verified role. Check my role position.");
          await member.roles.remove(verified, `Verification started by ${interaction.user.tag}`);
        }
        await member.roles.add(unverified, `Verification started by ${interaction.user.tag}`);
        approvedMembers.delete(qKey(guild.id, user.id));
        await setQueue(guild.id, user.id, { state: "awaiting", joinedAt: member.joinedAt });
      }

      const channel = await openPrivateChannel(member, cfg).catch(err => {
        console.error("Verify command: private channel creation failed:", err.message);
        return null;
      });
      return interaction.editReply(channel
        ? { content: `Private verification for ${user}: <#${channel.id}>.`, allowedMentions: { parse: [] } }
        : "The member has a verification request, but I couldn't open their private channel. Check my Manage Channels permission.");
    }
  }

  // ---------- Dashboard save hook ----------
  async function onConfigSaved(guildId, before, after) {
    if (!isOn(after)) return;
    if (!after.verifyEnabledAt) await setGuildConfig(guildId, { verifyEnabledAt: new Date() });
    const keys = ["verifyEnabled", "verifyChannelId", "verifyUnverifiedRoleId", "verifyReadOnlyChannels", "verifyAutoLock"];
    const changed = keys.some(k => String(before?.[k] ?? "") !== String(after[k] ?? ""));
    if (changed && after.verifyAutoLock !== false) {
      const guild = client.guilds.cache.get(guildId);
      if (guild) {
        applyLock(guild, await getGuildConfig(guildId))
          .then(r => sendLog(client, `🔒 Verification lock in ${guild.name}: ${r.changed} channel(s) updated${r.problems.length ? ` — ${r.problems.join(" | ")}` : ""}`))
          .catch(err => console.error("Verify lock failed:", err.message));
      }
    }
  }

  // ---------- Startup: load queue, catch members who joined while the bot was offline ----------
  async function onReady() {
    const all = await queue.find({}).toArray();
    for (const q of all) queueCache.set(qKey(q.guildId, q.userId), q.state);

    for (const guild of client.guilds.cache.values()) {
      try {
        let cfg = await getGuildConfig(guild.id);
        if (!isOn(cfg)) continue;
        if (!cfg.verifyEnabledAt) {
          cfg = { ...cfg, verifyEnabledAt: new Date() };
          await setGuildConfig(guild.id, { verifyEnabledAt: cfg.verifyEnabledAt });
        }
        const since = new Date(cfg.verifyEnabledAt).getTime();
        const members = await guild.members.fetch();
        const approved = new Set((await records.find({ guildId: guild.id, status: "approved" }, { projection: { userId: 1 } }).toArray()).map(r => r.userId));
        for (const id of approved) approvedMembers.add(qKey(guild.id, id));
        let caught = 0;
        for (const m of members.values()) {
          const queued = queueCache.has(qKey(guild.id, m.id));
          if (m.user.bot || isStaffMember(m)) continue;
          if (!queued && (!(m.joinedTimestamp > since) || approved.has(m.id))) continue;
          if (!queued && cfg.verifyVerifiedRoleId && m.roles.cache.has(cfg.verifyVerifiedRoleId)) continue;
          if (!cfg.verifyVerifiedRoleId && !m.roles.cache.has(cfg.verifyUnverifiedRoleId) && !queued) {
            // Without a Verified role we can't tell old-but-unrecorded members apart; only act on members that are clearly new
            if (Date.now() - m.joinedTimestamp > 7 * 86400000) continue;
          }
          if (!m.roles.cache.has(cfg.verifyUnverifiedRoleId)) {
            await m.roles.add(cfg.verifyUnverifiedRoleId, "Verification: joined while the bot was offline").catch(() => {});
          }
          if (!queued) {
            await setQueue(guild.id, m.id, { state: "awaiting", joinedAt: new Date(m.joinedTimestamp) });
            caught++;
          }
          await openPrivateChannel(m, cfg).catch(err => console.error("Verify: startup channel creation failed:", err.message));
        }
        // forget queue entries of members who left
        for (const q of all.filter(x => x.guildId === guild.id)) {
          if (!members.has(q.userId)) await dropQueue(guild.id, q.userId);
        }
        if (caught) await sendLog(client, `🛂 ${guild.name}: ${caught} member(s) joined while I was offline and were sent to verification.`);
      } catch (err) {
        console.error(`Verify startup sweep failed for ${guild.id}:`, err.message);
      }
    }

    setInterval(() => kickSweep().catch(err => console.error("Verify kick sweep failed:", err.message)), 10 * 60 * 1000);
  }

  // Kick members who never submitted within N hours (dashboard setting, 0 = off)
  async function kickSweep() {
    for (const guild of client.guilds.cache.values()) {
      const cfg = await getGuildConfig(guild.id);
      if (!isOn(cfg) || !(cfg.verifyKickAfterHours > 0)) continue;
      const cutoff = new Date(Date.now() - cfg.verifyKickAfterHours * 3600000);
      const late = await queue.find({ guildId: guild.id, state: "awaiting", joinedAt: { $lt: cutoff } }).limit(25).toArray();
      for (const q of late) {
        const m = await guild.members.fetch(q.userId).catch(() => null);
        if (!m) { await dropQueue(guild.id, q.userId); continue; }
        if (!isUnverified(m, cfg) || !m.kickable) continue;
        const reason = `Did not verify within ${cfg.verifyKickAfterHours} hour(s)`;
        await m.send(`You were removed from **${guild.name}** because you didn't verify within ${cfg.verifyKickAfterHours} hour(s). You're welcome to join again and verify.`).catch(() => {});
        if (await m.kick(reason).then(() => true).catch(() => false)) {
          await sendPublicModMessage(client, guild.id, "Verification timeout kick", m.user, client.user, reason, { color: 0x95A5A6 });
        }
      }
    }
  }

  return {
    onReady, onMemberAdd, onMemberRemove, onChannelCreate, onMessage, onConfigSaved,
    handleComponent, handleCommand, applyLock, isUnverified, isOn,
    isPrivateChannel: channel => !!privateOwner(channel || {})
  };
}
