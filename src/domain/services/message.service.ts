import { ConversationSummary, ChatMessage, MessageAttachment } from "../types/message";
import { createClient } from "@/lib/supabase/client";
import { uploadMessageFile, getSignedAttachmentUrls, type MessageAttachmentKind } from "@/lib/storage";
import { mapConversationSummary, mapMessageRow, mapAttachmentRow } from "@/domain/mappers/message.mapper";
import { PremiumRequiredError, VerificationRequiredError, isRlsViolation } from "@/domain/errors";
import type {
  ConversationParticipantRow,
  ConversationRow,
  MessageRow,
  MessageAttachmentRow,
  ProfileRow,
  ProfilePhotoRow
} from "@/lib/supabase/database.types";
import { getSessionUser } from "@/lib/supabase/session-user";

export type MessageUpdate = Pick<ChatMessage, "id" | "status" | "isRead" | "content" | "deletedAt" | "readAt">;

export interface IMessageService {
  getConversations(): Promise<ConversationSummary[]>;
  getMessages(conversationId: string): Promise<ChatMessage[]>;
  getOrCreateConversation(otherProfileId: string): Promise<string>;
  /** Le destinataire d'une invitation (jamais l'initiateur) accepte — la RLS `conversations_respond_to_invite` l'impose déjà, revérifiée côté service pour un message d'erreur clair. */
  acceptInvitation(conversationId: string): Promise<void>;
  declineInvitation(conversationId: string): Promise<void>;
  sendMessage(conversationId: string, content: string): Promise<ChatMessage>;
  sendFileAttachment(conversationId: string, file: File, kind: "IMAGE" | "VIDEO" | "DOCUMENT"): Promise<ChatMessage>;
  sendVoiceMessage(conversationId: string, blob: Blob, mimeType: string, durationSeconds: number): Promise<ChatMessage>;
  markAsRead(conversationId: string): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  toggleFavoriteConversation(conversationId: string, isFavorite: boolean): Promise<void>;
  /** Masque la conversation de ma propre liste — réapparaît automatiquement au prochain message échangé. */
  hideConversation(conversationId: string): Promise<void>;
  subscribeToConversation(conversationId: string, onMessage: (message: ChatMessage) => void): () => void;
  /** Tous mes nouveaux messages, toutes conversations confondues — sert à faire remonter/mettre à jour la liste des discussions même quand ce n'est pas la conversation actuellement ouverte. */
  subscribeToAllConversations(onMessage: (message: ChatMessage) => void): () => void;
  /** Propage en temps réel les changements de statut (accusés de lecture) et les suppressions. */
  subscribeToMessageUpdates(conversationId: string, onUpdate: (update: MessageUpdate) => void): () => void;
  broadcastTyping(conversationId: string): Promise<void>;
  subscribeToTyping(conversationId: string, onTyping: (userId: string) => void): () => void;
}

/** Un seul canal "typing" réutilisé par conversation — évite d'ouvrir un nouveau canal Realtime à chaque frappe. */
const typingSendChannels = new Map<string, ReturnType<ReturnType<typeof createClient>["channel"]>>();

/** Doit rester synchronisé avec le `< 3` de la policy RLS `conversations_insert` (20260831060000). */
const FREE_MONTHLY_INVITATION_LIMIT = 3;

async function getCurrentUserId(): Promise<string> {
  const supabase = createClient();
  const {
    data: { user }
  } = await getSessionUser(supabase);
  if (!user) throw new Error("Session expirée.");
  return user.id;
}

/**
 * Causes de refus nommées par le déclencheur `explain_message_send_block`
 * (migration 20261201100000). `messages_insert` réunit quatre conditions —
 * abonnement actif, photo validée, invitation acceptée, aucun blocage — et
 * la RLS les refusait toutes avec le même code générique (42501) : ce
 * service devinait alors, et devinait mal, puisqu'il annonçait « Passe
 * Premium » à des abonnés dont il ne manquait que la validation de la photo.
 * La base tranche désormais elle-même, et dit la même chose à tous les
 * clients — y compris l'application mobile, qui lit Supabase en direct.
 */
type SendBlockHint = "PREMIUM_REQUIRED" | "VERIFICATION_REQUIRED" | "CONVERSATION_BLOCKED" | "INVITATION_PENDING" | "INVITATION_DECLINED";

const SEND_BLOCK_HINTS: SendBlockHint[] = [
  "PREMIUM_REQUIRED",
  "VERIFICATION_REQUIRED",
  "CONVERSATION_BLOCKED",
  "INVITATION_PENDING",
  "INVITATION_DECLINED"
];

function sendBlockHint(error: unknown): SendBlockHint | null {
  if (!error || typeof error !== "object" || !("hint" in error)) return null;
  const hint = (error as { hint?: string | null }).hint;
  return SEND_BLOCK_HINTS.find((candidate) => candidate === hint) ?? null;
}

/**
 * Transforme le refus de la base en erreur typée, pour que l'écran de
 * messagerie ouvre le bon panneau (offres Premium, validation de photo)
 * plutôt que d'afficher un bandeau rouge indifférencié. Le texte affiché
 * reste celui de la base : une seule formulation, partout.
 */
async function throwSendError(error: unknown, conversationId: string, myId: string): Promise<never> {
  const message = (error as { message?: string } | null)?.message;

  switch (sendBlockHint(error)) {
    case "PREMIUM_REQUIRED":
      throw new PremiumRequiredError(message || "Passe Premium pour envoyer des messages.");
    case "VERIFICATION_REQUIRED":
      throw new VerificationRequiredError(
        message || "Ton abonnement est bien actif : il ne manque que la validation de ta photo de profil pour pouvoir écrire."
      );
    case "CONVERSATION_BLOCKED":
    case "INVITATION_PENDING":
    case "INVITATION_DECLINED":
      throw new Error(message || "Le message n'a pas pu être envoyé.");
  }

  // Rempart si le refus vient de la RLS seule (42501 nu) : on départage à
  // la main, dans le même ordre que le déclencheur, pour ne jamais renvoyer
  // quelqu'un vers la page Premium alors qu'il a déjà payé.
  const supabase = createClient();
  const [{ data: me }, { data: rights }, { data: other }] = await Promise.all([
    supabase.from("profiles").select("photo_verification_status, is_staff").eq("id", myId).maybeSingle(),
    supabase.from("profile_restricted").select("subscription_status").eq("id", myId).maybeSingle(),
    supabase.from("conversation_participants").select("user_id").eq("conversation_id", conversationId).neq("user_id", myId).maybeSingle()
  ]);

  if (other) {
    // `is_blocked` est SECURITY DEFINER : contourne la RLS de `blocks` (qui
    // ne laisse chacun voir que les blocages qu'il a lui-même initiés) pour
    // détecter aussi le cas où c'est l'AUTRE qui m'a bloqué entre-temps.
    const { data: blocked } = await supabase.rpc("is_blocked", { a: myId, b: other.user_id });
    if (blocked) throw new Error("Tu ne peux plus échanger avec cette personne.");
  }

  if (!me?.is_staff) {
    if (rights?.subscription_status !== "ACTIVE") {
      throw new PremiumRequiredError("Passe Premium pour envoyer des messages.");
    }
    if (me?.photo_verification_status !== "VERIFIED") {
      throw new VerificationRequiredError(
        "Ton abonnement est bien actif : il ne manque que la validation de ta photo de profil pour pouvoir écrire."
      );
    }
  }

  const { data: conversation } = await supabase.from("conversations").select("status").eq("id", conversationId).maybeSingle();
  if (conversation && conversation.status !== "ACCEPTED") {
    throw new Error(
      conversation.status === "DECLINED"
        ? "Cette invitation a été refusée : la conversation est close."
        : "Vous pourrez échanger dès que l'invitation à discuter aura été acceptée."
    );
  }

  throw new Error(message || "Le message n'a pas pu être envoyé. Réessaie dans un instant.");
}

async function hydrateMessages(rows: MessageRow[], recipientId: string): Promise<ChatMessage[]> {
  if (rows.length === 0) return [];
  const supabase = createClient();
  const messageIds = rows.map((r) => r.id);

  const { data: attachmentRows } = await supabase.from("message_attachments").select("*").in("message_id", messageIds);
  const attachments = (attachmentRows ?? []) as MessageAttachmentRow[];

  const paths = attachments.map((a) => a.storage_path);
  const signedUrls = await getSignedAttachmentUrls("message-attachments", paths);

  const attachmentsByMessage = new Map<string, MessageAttachment[]>();
  attachments.forEach((a) => {
    const list = attachmentsByMessage.get(a.message_id) ?? [];
    list.push(mapAttachmentRow(a, signedUrls[a.storage_path]));
    attachmentsByMessage.set(a.message_id, list);
  });

  return rows.map((row) => mapMessageRow(row, recipientId, attachmentsByMessage.get(row.id) ?? []));
}

class MessageServiceSupabase implements IMessageService {
  async getConversations(): Promise<ConversationSummary[]> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    const { data: myParticipations } = await supabase
      .from("conversation_participants")
      .select("*")
      .eq("user_id", myId)
      .is("hidden_at", null);

    const participations = (myParticipations ?? []) as ConversationParticipantRow[];
    if (participations.length === 0) return [];

    const conversationIds = participations.map((p) => p.conversation_id);

    const [{ data: conversationRows }, { data: otherParticipants }, { data: lastMessages }, { data: unreadRows }] = await Promise.all([
      supabase.from("conversations").select("*").in("id", conversationIds),
      supabase.from("conversation_participants").select("*").in("conversation_id", conversationIds).neq("user_id", myId),
      supabase.from("messages").select("*").in("conversation_id", conversationIds).order("created_at", { ascending: false }),
      supabase.from("messages").select("conversation_id, created_at").in("conversation_id", conversationIds).neq("sender_id", myId)
    ]);

    const conversationsById = new Map<string, ConversationRow>((conversationRows as ConversationRow[] | null ?? []).map((c) => [c.id, c]));

    const otherByConversation = new Map<string, string>();
    (otherParticipants as ConversationParticipantRow[] | null)?.forEach((p) => otherByConversation.set(p.conversation_id, p.user_id));

    const otherProfileIds = [...new Set(otherByConversation.values())];
    const [{ data: profiles }, { data: photos }] = await Promise.all([
      otherProfileIds.length > 0 ? supabase.from("profiles").select("*").in("id", otherProfileIds) : Promise.resolve({ data: [] }),
      otherProfileIds.length > 0 ? supabase.from("profile_photos").select("*").in("profile_id", otherProfileIds) : Promise.resolve({ data: [] })
    ]);

    const profilesById = new Map<string, ProfileRow>((profiles as ProfileRow[] | null ?? []).map((p) => [p.id, p]));
    const photosByProfile = new Map<string, ProfilePhotoRow[]>();
    (photos as ProfilePhotoRow[] | null ?? []).forEach((p) => {
      const list = photosByProfile.get(p.profile_id) ?? [];
      list.push(p);
      photosByProfile.set(p.profile_id, list);
    });

    const lastMessageByConversation = new Map<string, MessageRow>();
    (lastMessages as MessageRow[] | null ?? []).forEach((m) => {
      if (!lastMessageByConversation.has(m.conversation_id)) lastMessageByConversation.set(m.conversation_id, m);
    });

    const summaries: ConversationSummary[] = [];
    for (const participation of participations) {
      const conversation = conversationsById.get(participation.conversation_id);
      // Une invitation refusée ne doit plus jamais réapparaître dans la liste de qui que ce soit.
      if (!conversation || conversation.status === "DECLINED") continue;

      const otherId = otherByConversation.get(participation.conversation_id);
      const otherProfile = otherId ? profilesById.get(otherId) : undefined;
      if (!otherProfile) continue;

      const lastMsgRow = lastMessageByConversation.get(participation.conversation_id);
      const lastMessage = lastMsgRow ? mapMessageRow(lastMsgRow, myId) : undefined;

      const unreadCount = (unreadRows as { conversation_id: string; created_at: string }[] | null ?? []).filter(
        (row) => row.conversation_id === participation.conversation_id && new Date(row.created_at) > new Date(participation.last_read_at)
      ).length;

      summaries.push(
        mapConversationSummary(
          participation.conversation_id,
          otherProfile,
          photosByProfile.get(otherProfile.id) ?? [],
          lastMessage,
          unreadCount,
          participation.is_favorite,
          lastMsgRow?.created_at ?? participation.joined_at,
          conversation.status,
          conversation.initiated_by === myId,
          conversation.is_system_broadcast
        )
      );
    }

    return summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  async getMessages(conversationId: string): Promise<ChatMessage[]> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    const { data, error } = await supabase
      .from("messages")
      .select("*")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true });

    if (error || !data) return [];
    return hydrateMessages(data as MessageRow[], myId);
  }

  async getOrCreateConversation(otherProfileId: string): Promise<string> {
    const supabase = createClient();
    const myId = await getCurrentUserId();
    if (myId === otherProfileId) throw new Error("Impossible de démarrer une conversation avec soi-même.");

    // Vérifié en amont (message d'erreur précis) plutôt que de laisser la
    // RLS renvoyer une violation générique qu'on ne pourrait pas distinguer
    // d'un blocage Premium.
    const { data: viewerRow } = await supabase.from("profiles").select("photo_verification_status, is_staff").eq("id", myId).single();
    if (viewerRow && viewerRow.photo_verification_status !== "VERIFIED" && !viewerRow.is_staff) {
      throw new VerificationRequiredError("Valide ton profil pour contacter ce membre.");
    }

    // Les invitations sont gratuites mais plafonnées pour un membre gratuit
    // (FREE_MONTHLY_INVITATION_LIMIT) — la RLS `conversations_insert` applique
    // la même règle en dernier rempart, ceci ne sert qu'à afficher un message
    // précis plutôt qu'une violation RLS générique. La messagerie, elle, reste
    // verrouillée Premium en toutes circonstances une fois la conversation
    // acceptée (cf. `messages_insert` / `canSendMessages` côté UI) : ce n'est
    // pas ce compteur-ci qui la contrôle.
    if (!viewerRow?.is_staff) {
      const { data: restrictedRow } = await supabase.from("profile_restricted").select("subscription_status").eq("id", myId).single();
      if (restrictedRow?.subscription_status !== "ACTIVE") {
        const startOfMonth = new Date();
        startOfMonth.setDate(1);
        startOfMonth.setHours(0, 0, 0, 0);
        const { count } = await supabase
          .from("conversations")
          .select("id", { count: "exact", head: true })
          .eq("initiated_by", myId)
          .gte("created_at", startOfMonth.toISOString());
        if ((count ?? 0) >= FREE_MONTHLY_INVITATION_LIMIT) {
          throw new PremiumRequiredError(
            `Tu as atteint la limite de ${FREE_MONTHLY_INVITATION_LIMIT} invitations gratuites ce mois-ci. Passe Premium pour en envoyer en illimité.`
          );
        }
      }
    }

    const { data: mine } = await supabase.from("conversation_participants").select("conversation_id").eq("user_id", myId);
    const myConversationIds = (mine ?? []).map((r) => r.conversation_id);

    if (myConversationIds.length > 0) {
      const { data: existing } = await supabase
        .from("conversation_participants")
        .select("conversation_id")
        .eq("user_id", otherProfileId)
        .in("conversation_id", myConversationIds)
        .maybeSingle();

      if (existing) return existing.conversation_id;
    }

    const { data: newConversationId, error } = await supabase.rpc("create_conversation_with_participant", {
      other_user_id: otherProfileId
    });
    if (isRlsViolation(error)) throw new PremiumRequiredError();
    if (error || !newConversationId) throw new Error(error?.message ?? "Impossible de créer la conversation.");

    return newConversationId;
  }

  async acceptInvitation(conversationId: string): Promise<void> {
    const supabase = createClient();
    const { error } = await supabase.from("conversations").update({ status: "ACCEPTED" }).eq("id", conversationId);
    if (error) throw new Error("Impossible d'accepter cette invitation.");
  }

  async declineInvitation(conversationId: string): Promise<void> {
    const supabase = createClient();
    const { error } = await supabase.from("conversations").update({ status: "DECLINED" }).eq("id", conversationId);
    if (error) throw new Error("Impossible de refuser cette invitation.");
  }

  async sendMessage(conversationId: string, content: string): Promise<ChatMessage> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    const { data, error } = await supabase
      .from("messages")
      .insert({ conversation_id: conversationId, sender_id: myId, type: "TEXT", content, status: "SENT" })
      .select()
      .single();

    if (error && (isRlsViolation(error) || sendBlockHint(error))) await throwSendError(error, conversationId, myId);
    if (error || !data) throw new Error(error?.message ?? "Le message n'a pas pu être envoyé.");
    return mapMessageRow(data as MessageRow, myId);
  }

  async sendFileAttachment(conversationId: string, file: File, kind: "IMAGE" | "VIDEO" | "DOCUMENT"): Promise<ChatMessage> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    const { path } = await uploadMessageFile(conversationId, file, kind as MessageAttachmentKind);

    const { data: message, error } = await supabase
      .from("messages")
      .insert({ conversation_id: conversationId, sender_id: myId, type: kind, content: file.name, status: "SENT" })
      .select()
      .single();

    if (error && (isRlsViolation(error) || sendBlockHint(error))) await throwSendError(error, conversationId, myId);
    if (error || !message) throw new Error(error?.message ?? "L'envoi a échoué.");

    await supabase.from("message_attachments").insert({
      message_id: message.id,
      type: kind === "DOCUMENT" ? "DOCUMENT" : kind === "VIDEO" ? "VIDEO" : "IMAGE",
      storage_path: path,
      file_name: file.name,
      size_bytes: file.size,
      mime_type: file.type
    });

    const [hydrated] = await hydrateMessages([message as MessageRow], myId);
    return hydrated;
  }

  async sendVoiceMessage(conversationId: string, blob: Blob, mimeType: string, durationSeconds: number): Promise<ChatMessage> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    // L'extension n'a qu'une valeur cosmétique (nom de fichier affiché) — c'est
    // le `type` du Blob, préservé jusque dans le File ci-dessous, qui détermine
    // le Content-Type réellement stocké et donc la lecture côté destinataire.
    const extension = mimeType.includes("mp4") || mimeType.includes("aac") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm";
    const file = new File([blob], `voice-${Date.now()}.${extension}`, { type: mimeType });

    const { path } = await uploadMessageFile(conversationId, file, "AUDIO");

    const { data: message, error } = await supabase
      .from("messages")
      .insert({ conversation_id: conversationId, sender_id: myId, type: "VOICE", status: "SENT" })
      .select()
      .single();

    if (error && (isRlsViolation(error) || sendBlockHint(error))) await throwSendError(error, conversationId, myId);
    if (error || !message) throw new Error(error?.message ?? "L'envoi a échoué.");

    await supabase.from("message_attachments").insert({
      message_id: message.id,
      type: "AUDIO",
      storage_path: path,
      file_name: file.name,
      size_bytes: file.size,
      mime_type: mimeType,
      duration_seconds: Math.round(durationSeconds)
    });

    const [hydrated] = await hydrateMessages([message as MessageRow], myId);
    return hydrated;
  }

  async markAsRead(conversationId: string): Promise<void> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    // `last_read_at` alimente uniquement MON propre compteur de non-lus —
    // toujours mis à jour, indépendamment du réglage ci-dessous qui ne
    // concerne que ce que L'AUTRE voit de moi.
    await supabase.from("conversation_participants").update({ last_read_at: new Date().toISOString() }).eq("conversation_id", conversationId).eq("user_id", myId);

    // "Afficher les confirmations de lecture" (show_read_receipts) : si je
    // l'ai désactivé, l'expéditeur ne doit jamais voir que j'ai lu son
    // message — ce contrôle n'existait pas avant, le statut passait toujours à READ.
    const { data: myProfile } = await supabase.from("profiles").select("show_read_receipts").eq("id", myId).single();
    if (!myProfile?.show_read_receipts) return;

    await supabase
      .from("messages")
      .update({ status: "READ", read_at: new Date().toISOString() })
      .eq("conversation_id", conversationId)
      .neq("sender_id", myId)
      .neq("status", "READ");
  }

  async deleteMessage(messageId: string): Promise<void> {
    const supabase = createClient();
    const myId = await getCurrentUserId();
    // Filtre applicatif en plus du trigger DB (guard_message_update) qui
    // interdit désormais réellement à un simple participant de supprimer le
    // message de quelqu'un d'autre — défense en profondeur, pas la seule barrière.
    await supabase.from("messages").update({ deleted_at: new Date().toISOString(), content: null }).eq("id", messageId).eq("sender_id", myId);
  }

  async toggleFavoriteConversation(conversationId: string, isFavorite: boolean): Promise<void> {
    const supabase = createClient();
    const myId = await getCurrentUserId();
    await supabase.from("conversation_participants").update({ is_favorite: isFavorite }).eq("conversation_id", conversationId).eq("user_id", myId);
  }

  async hideConversation(conversationId: string): Promise<void> {
    const supabase = createClient();
    const myId = await getCurrentUserId();
    await supabase
      .from("conversation_participants")
      .update({ hidden_at: new Date().toISOString() })
      .eq("conversation_id", conversationId)
      .eq("user_id", myId);
  }

  subscribeToConversation(conversationId: string, onMessage: (message: ChatMessage) => void): () => void {
    const supabase = createClient();
    let cancelled = false;

    const channel = supabase
      .channel(`messages:${conversationId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "messages", filter: `conversation_id=eq.${conversationId}` },
        async (payload) => {
          if (cancelled) return;
          const myId = await getCurrentUserId();
          const [hydrated] = await hydrateMessages([payload.new as MessageRow], myId);
          onMessage(hydrated);
        }
      )
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }

  /**
   * Sans filtre `conversation_id` — la RLS `messages_select` (participant
   * uniquement) s'applique déjà à ce que Realtime peut me transmettre, donc
   * je ne reçois jamais que mes propres conversations. Nécessaire pour faire
   * remonter/mettre à jour une discussion dans la liste de gauche même
   * lorsqu'elle n'est pas celle actuellement ouverte (`subscribeToConversation`
   * est scoping à une seule conversation à la fois).
   */
  subscribeToAllConversations(onMessage: (message: ChatMessage) => void): () => void {
    const supabase = createClient();
    let cancelled = false;

    const channel = supabase
      .channel("messages:all")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, async (payload) => {
        if (cancelled) return;
        const myId = await getCurrentUserId();
        const [hydrated] = await hydrateMessages([payload.new as MessageRow], myId);
        onMessage(hydrated);
      })
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }

  async broadcastTyping(conversationId: string): Promise<void> {
    const supabase = createClient();
    const myId = await getCurrentUserId();

    let channel = typingSendChannels.get(conversationId);
    if (!channel) {
      channel = supabase.channel(`typing:${conversationId}`);
      channel.subscribe();
      typingSendChannels.set(conversationId, channel);
    }
    await channel.send({ type: "broadcast", event: "typing", payload: { userId: myId } });
  }

  subscribeToTyping(conversationId: string, onTyping: (userId: string) => void): () => void {
    const supabase = createClient();
    const channel = supabase
      .channel(`typing:${conversationId}`)
      .on("broadcast", { event: "typing" }, (payload) => {
        onTyping(payload.payload.userId as string);
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
      const sendChannel = typingSendChannels.get(conversationId);
      if (sendChannel) {
        supabase.removeChannel(sendChannel);
        typingSendChannels.delete(conversationId);
      }
    };
  }

  subscribeToMessageUpdates(conversationId: string, onUpdate: (update: MessageUpdate) => void): () => void {
    const supabase = createClient();
    const channel = supabase
      .channel(`messages-updates:${conversationId}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "messages", filter: `conversation_id=eq.${conversationId}` },
        (payload) => {
          const row = payload.new as MessageRow;
          onUpdate({
            id: row.id,
            status: row.status,
            isRead: row.status === "READ",
            content: row.content ?? "",
            deletedAt: row.deleted_at ?? undefined,
            readAt: row.read_at ?? undefined
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }
}

export const messageService = new MessageServiceSupabase();
