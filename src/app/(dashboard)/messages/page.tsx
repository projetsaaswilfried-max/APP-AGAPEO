"use client";

import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ConversationSummary, ChatMessage } from "@/domain/types/message";
import { messageService } from "@/domain/services/message.service";
import { useSession } from "@/core/providers/session-provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/core/query-keys";
import { cancelInvitationAction } from "@/lib/actions/invitation.actions";
import { ConversationListItem } from "@/components/features/messages/conversation-list-item";
import { MessageBubble, PendingVoiceBubble } from "@/components/features/messages/message-bubble";
import { ChatInputBar, PendingFilePayload, PendingVoicePayload } from "@/components/features/messages/chat-input-bar";
import { SearchInput } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Avatar } from "@/components/ui/avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { ArrowLeft, MessageSquare, AlertCircle, MoreVertical, Flag, Ban, Bookmark, Trash2, Heart, ImageIcon, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { ReportModal } from "@/components/features/moderation/report-modal";
import { BlockConfirmModal } from "@/components/features/moderation/block-confirm-modal";
import { PremiumRequiredModal } from "@/components/features/premium/premium-required-modal";
import { VerificationRequiredModal } from "@/components/features/discover/verification-required-modal";
import { AccessExpiredState } from "@/components/features/premium/access-expired-state";
import { PremiumRequiredError, VerificationRequiredError } from "@/domain/errors";
import { isProfileComplete } from "@/domain/profile-completeness";
import { requestMatchAction, respondToMatchAction, cancelMatchAction, getMatchForConversationAction } from "@/lib/actions/match.actions";
import type { MatchRow } from "@/lib/supabase/database.types";

/** Fait remonter une conversation en tête de liste tout en lui appliquant des mises à jour (dernier message, compteur non lu...) — jamais un simple `.map()` qui laisserait sa position inchangée. */
function moveConversationToTop(
  conversations: ConversationSummary[],
  conversationId: string,
  updates: Partial<ConversationSummary>
): ConversationSummary[] {
  const idx = conversations.findIndex((c) => c.id === conversationId);
  if (idx === -1) return conversations;
  const updated = { ...conversations[idx], ...updates };
  const rest = conversations.filter((_, i) => i !== idx);
  return [updated, ...rest];
}

/** Nombre de discussions récentes dont les messages sont préchargés dès l'arrivée sur la page. */
const PREFETCH_CONVERSATIONS = 6;

/**
 * Ouvre / ferme une discussion dans l'URL via l'API History native (intégrée
 * au routeur Next, cf. docs "Native History API") plutôt que router.replace :
 * pas d'aller-retour serveur, donc la page ET AppShell (qui masque le header
 * sur mobile) basculent dans la même image — plus de mise en page
 * intermédiaire déformée à l'ouverture ou au retour.
 */
function setConversationInUrl(convId: string | null) {
  window.history.replaceState(null, "", convId ? `/messages?conversation=${convId}` : "/messages");
}

function MessagesPageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user, profile } = useSession();
  const canSendMessages = profile.subscription_status === "ACTIVE" || profile.role !== "USER";
  // La RLS exige EN PLUS un profil vérifié pour écrire (messages_insert,
  // conversations_insert). Sans ce garde, un membre Premium non vérifié
  // pouvait composer puis envoyer et ne récoltait qu'un « L'envoi a échoué »
  // opaque : il payait sans jamais comprendre ce qui le bloquait. Même
  // idiome que les favoris (account-favorites.tsx) et « qui s'intéresse à
  // toi » (account-who-likes-me.tsx), qui distinguent déjà consultation
  // (Premium) et interaction (Premium + vérification).
  const canInteract = profile.photo_verification_status === "VERIFIED" || profile.is_staff;
  const queryClient = useQueryClient();
  const conversationsQueryKey = queryKeys.conversations(user.id);
  // Retour sur Messages : la dernière liste s'affiche tout de suite (cache
  // React Query, partagé et persistant le temps de l'onglet), rafraîchie
  // ensuite. Les mises à jour locales (temps réel, actions ci-dessous)
  // passent par ce même cache via setConversations, qui en garde la forme —
  // un simple updater (prev) => next — pour que tous les appels existants
  // plus bas dans ce fichier restent inchangés.
  const { data: conversations = [], isLoading: isLoadingConvs } = useQuery({
    queryKey: conversationsQueryKey,
    queryFn: () => messageService.getConversations(),
    staleTime: 30 * 1000
  });
  const setConversations = useCallback(
    (updater: (prev: ConversationSummary[]) => ConversationSummary[]) => {
      queryClient.setQueryData<ConversationSummary[]>(conversationsQueryKey, (prev) => updater(prev ?? []));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, user.id]
  );
  const [activeConvId, setActiveConvId] = useState<string | null>(searchParams.get("conversation"));
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [isLoadingMessages, setIsLoadingMessages] = useState(true);
  // Lu dans l'URL — même source que AppShell, pour que les deux changent ensemble.
  const isMobileChatOpen = Boolean(searchParams.get("conversation"));
  const [sendError, setSendError] = useState<string | null>(null);
  const [otherIsTyping, setOtherIsTyping] = useState(false);
  const [isHeaderMenuOpen, setIsHeaderMenuOpen] = useState(false);
  const [isProfileOptionsOpen, setIsProfileOptionsOpen] = useState(false);
  const [isAvatarLightboxOpen, setIsAvatarLightboxOpen] = useState(false);
  const [isReportOpen, setIsReportOpen] = useState(false);
  const [isBlockOpen, setIsBlockOpen] = useState(false);
  const [isDeleteConvOpen, setIsDeleteConvOpen] = useState(false);
  const [isDeletingConv, setIsDeletingConv] = useState(false);
  const [isPremiumRequiredOpen, setIsPremiumRequiredOpen] = useState(false);
  const [isVerificationRequiredOpen, setIsVerificationRequiredOpen] = useState(false);
  const [isInviteBusy, setIsInviteBusy] = useState(false);
  const [activeMatch, setActiveMatch] = useState<MatchRow | null>(null);
  const [isMatchBusy, setIsMatchBusy] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [isMatchRequestConfirmOpen, setIsMatchRequestConfirmOpen] = useState(false);
  const [isMatchAcceptConfirmOpen, setIsMatchAcceptConfirmOpen] = useState(false);
  // Notes vocales en cours d'envoi (affichées tout de suite, comme WhatsApp), dans l'ordre d'envoi —
  // chacune rattachée à la discussion où elle a été enregistrée, même si on en change pendant l'envoi.
  const [pendingVoices, setPendingVoices] = useState<{ conversationId: string; durationSeconds: number }[]>([]);
  const pendingVoicesRef = useRef(pendingVoices);
  const updatePendingVoices = (update: (prev: typeof pendingVoices) => typeof pendingVoices) => {
    pendingVoicesRef.current = update(pendingVoicesRef.current);
    setPendingVoices(pendingVoicesRef.current);
  };

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  // Ref (pas un state) : lue/écrite en dehors du cycle de rendu React, par le
  // ResizeObserver et le gestionnaire de scroll ci-dessous — aucun des deux
  // ne doit déclencher de re-render à chaque appel.
  const isPinnedToBottomRef = useRef(true);
  // Messages déjà chargés par discussion : rouvrir une discussion (ou en
  // ouvrir une préchargée) affiche son contenu immédiatement, puis le
  // rafraîchit en arrière-plan — plus d'écran de chargement à chaque clic.
  const messageCacheRef = useRef(new Map<string, ChatMessage[]>());
  const activeConvIdRef = useRef(activeConvId);
  // Effet de mise en page : exécuté avant les effets classiques (dont celui qui charge les messages).
  useLayoutEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadMessages = useCallback(async (convId: string) => {
    const cached = messageCacheRef.current.get(convId);
    setMessages(cached ?? []);
    setIsLoadingMessages(!cached);
    try {
      const data = await messageService.getMessages(convId);
      messageCacheRef.current.set(convId, data);
      // Une autre discussion a été ouverte entre-temps : on ne l'écrase pas.
      if (activeConvIdRef.current !== convId) return;
      setMessages(data);
      await messageService.markAsRead(convId);
      // Le marquage côté serveur ci-dessus ne met pas à jour, à lui seul, le
      // badge affiché dans la liste de gauche — sans ça, le chiffre restait
      // affiché tant que la page n'était pas rechargée.
      setConversations((prev) => prev.map((c) => (c.id === convId ? { ...c, unreadCount: 0 } : c)));
    } catch (err) {
      console.error(err);
    } finally {
      if (activeConvIdRef.current === convId) setIsLoadingMessages(false);
    }
  }, [setConversations]);

  // Préchargement discret des discussions récentes, une fois la liste reçue.
  const hasPrefetchedRef = useRef(false);
  useEffect(() => {
    if (hasPrefetchedRef.current || conversations.length === 0) return;
    hasPrefetchedRef.current = true;
    conversations
      .filter((c) => c.status === "ACCEPTED" && !messageCacheRef.current.has(c.id))
      .slice(0, PREFETCH_CONVERSATIONS)
      .forEach((c) => {
        messageService
          .getMessages(c.id)
          .then((data) => {
            if (!messageCacheRef.current.has(c.id)) messageCacheRef.current.set(c.id, data);
          })
          .catch(() => {});
      });
  }, [conversations]);

  // Le cache suit la discussion ouverte (messages envoyés, reçus, supprimés).
  useEffect(() => {
    if (activeConvId && !isLoadingMessages) messageCacheRef.current.set(activeConvId, messages);
  }, [activeConvId, messages, isLoadingMessages]);

  useEffect(() => {
    if (activeConvId) loadMessages(activeConvId);
  }, [activeConvId, loadMessages]);

  const scrollToBottom = useCallback(() => {
    const el = messagesContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  /** Met à jour l'ancrage en fonction de la position réelle de lecture — jamais ramenée de force en bas tant qu'elle relit l'historique plus haut. */
  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    isPinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  // Ouvrir une conversation (même une autre, en cours de session) doit
  // TOUJOURS retomber en bas, quelle qu'ait été la position de lecture
  // précédente — l'ancrage se recoupe ensuite au premier scroll manuel vers
  // le haut (cf. handleMessagesScroll).
  useEffect(() => {
    isPinnedToBottomRef.current = true;
  }, [activeConvId]);

  // Tant que l'ancrage est actif (conversation qui vient de s'ouvrir, ou
  // lecture déjà à jour), tout changement de hauteur du contenu — nouveau
  // message ENVOYÉ/REÇU, mais aussi une image jointe ou un avatar qui finit
  // de charger et décale la mise en page après coup — recolle immédiatement
  // la vue en bas via le ResizeObserver ci-dessous. C'est ce dernier point
  // (chargement tardif d'images) qui posait problème sur les longues
  // conversations : un simple délai fixe après le montage ne suffisait pas
  // dès que le chargement des images prenait plus de temps que prévu (plus
  // de messages = plus d'images = plus de temps de chargement, en particulier
  // sur une connexion lente) — un ResizeObserver réagit à la vraie hauteur du
  // contenu, quel que soit le temps que ça prend.
  //
  // `isLoadingMessages` fait partie des dépendances en plus de `messages` :
  // loadMessages() appelle setMessages(data) AVANT un `await` (markAsRead),
  // puis setIsLoadingMessages(false) APRÈS — React peut donc les répartir sur
  // deux rendus distincts. Le rendu où le contenu (et donc `messagesEndRef`)
  // apparaît enfin dans le DOM est celui où `isLoadingMessages` bascule à
  // `false`, pas forcément celui où `messages` change — sans cette
  // dépendance, cet effet peut s'exécuter uniquement pendant que le squelette
  // de chargement est encore affiché, alors que la vraie liste (et sa
  // référence) n'existe pas encore, et jamais retenter une fois montée.
  // useLayoutEffect : la vue est recollée en bas AVANT que le navigateur ne
  // peigne — on ne voit jamais la discussion s'afficher en haut puis sauter.
  useLayoutEffect(() => {
    if (isPinnedToBottomRef.current) scrollToBottom();

    const content = messagesContentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (isPinnedToBottomRef.current) scrollToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [messages, isLoadingMessages, scrollToBottom]);

  useEffect(() => {
    if (!activeConvId) return;

    const unsubscribeMessages = messageService.subscribeToConversation(activeConvId, (message) => {
      if (message.senderId === user.id) return;
      setMessages((prev) => [...prev, message]);
      void messageService.markAsRead(activeConvId);
      setOtherIsTyping(false);
    });

    const unsubscribeTyping = messageService.subscribeToTyping(activeConvId, (userId) => {
      if (userId === user.id) return;
      setOtherIsTyping(true);
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = setTimeout(() => setOtherIsTyping(false), 3000);
    });

    const unsubscribeUpdates = messageService.subscribeToMessageUpdates(activeConvId, (update) => {
      setMessages((prev) => {
        if (update.deletedAt) return prev.filter((m) => m.id !== update.id);
        return prev.map((m) => (m.id === update.id ? { ...m, ...update } : m));
      });
    });

    return () => {
      unsubscribeMessages();
      unsubscribeTyping();
      unsubscribeUpdates();
      setOtherIsTyping(false);
    };
  }, [activeConvId, user.id]);

  // Toutes conversations confondues (pas seulement celle ouverte) : sans ça,
  // recevoir un message dans une AUTRE discussion ne la faisait ni remonter
  // en tête de liste, ni apparaître avec son compteur non lu à jour, tant
  // que la page n'était pas rechargée.
  useEffect(() => {
    const unsubscribe = messageService.subscribeToAllConversations((message) => {
      if (message.senderId === user.id) return;
      setConversations((prev) => {
        const isActive = message.conversationId === activeConvId;
        const current = prev.find((c) => c.id === message.conversationId);
        if (!current) return prev;
        return moveConversationToTop(prev, message.conversationId, {
          lastMessage: message,
          updatedAt: new Date().toISOString(),
          unreadCount: isActive ? current.unreadCount : current.unreadCount + 1
        });
      });
    });
    return unsubscribe;
  }, [user.id, activeConvId, setConversations]);

  const activeConv = conversations.find((c) => c.id === activeConvId);
  const filteredConversations = conversations.filter((c) =>
    searchQuery ? `${c.participant.firstName} ${c.participant.lastName}`.toLowerCase().includes(searchQuery.toLowerCase()) : true
  );

  useEffect(() => {
    if (!activeConvId || activeConv?.status !== "ACCEPTED") {
      setActiveMatch(null);
      return;
    }
    let cancelled = false;
    getMatchForConversationAction(activeConvId).then((match) => {
      if (!cancelled) setActiveMatch(match);
    });
    return () => {
      cancelled = true;
    };
  }, [activeConvId, activeConv?.status]);

  const handleSelectConversation = (convId: string) => {
    setActiveConvId(convId);
    setConversationInUrl(convId);
  };

  const handleBackToList = () => {
    setConversationInUrl(null);
  };

  const handleTyping = useCallback(() => {
    if (activeConvId) void messageService.broadcastTyping(activeConvId);
  }, [activeConvId]);

  const handleAcceptInvitation = async () => {
    if (!activeConvId) return;
    setIsInviteBusy(true);
    try {
      await messageService.acceptInvitation(activeConvId);
      setConversations((prev) => prev.map((c) => (c.id === activeConvId ? { ...c, status: "ACCEPTED" } : c)));
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Impossible d'accepter cette invitation.");
      setTimeout(() => setSendError(null), 4000);
    } finally {
      setIsInviteBusy(false);
    }
  };

  /** L'expéditeur retire son invitation tant qu'elle est sans réponse (cf. cancelInvitationAction). */
  const handleCancelInvitation = async () => {
    if (!activeConvId) return;
    setIsInviteBusy(true);
    const result = await cancelInvitationAction(activeConvId);
    if (result.error) {
      setSendError(result.error);
      setTimeout(() => setSendError(null), 4000);
    } else {
      setConversations((prev) => prev.filter((c) => c.id !== activeConvId));
      setActiveConvId(null);
      setConversationInUrl(null);
    }
    setIsInviteBusy(false);
  };

  const handleDeclineInvitation = async () => {
    if (!activeConvId) return;
    setIsInviteBusy(true);
    try {
      await messageService.declineInvitation(activeConvId);
      setConversations((prev) => prev.filter((c) => c.id !== activeConvId));
      setActiveConvId(null);
      setConversationInUrl(null);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Impossible de refuser cette invitation.");
      setTimeout(() => setSendError(null), 4000);
    } finally {
      setIsInviteBusy(false);
    }
  };

  const handleRequestMatch = async () => {
    if (!activeConvId) return;
    setIsMatchRequestConfirmOpen(false);
    setIsMatchBusy(true);
    setMatchError(null);
    const result = await requestMatchAction(activeConvId);
    if ("error" in result) {
      setMatchError(result.error);
      setTimeout(() => setMatchError(null), 4000);
    } else {
      setActiveMatch(await getMatchForConversationAction(activeConvId));
    }
    setIsMatchBusy(false);
  };

  const handleRespondToMatch = async (accept: boolean) => {
    if (!activeMatch || !activeConvId) return;
    setIsMatchAcceptConfirmOpen(false);
    setIsMatchBusy(true);
    const result = await respondToMatchAction(activeMatch.id, accept);
    if ("error" in result) {
      setMatchError(result.error);
      setTimeout(() => setMatchError(null), 4000);
    } else {
      setActiveMatch(await getMatchForConversationAction(activeConvId));
    }
    setIsMatchBusy(false);
  };

  const handleCancelMatch = async () => {
    if (!activeMatch) return;
    setIsMatchBusy(true);
    const result = await cancelMatchAction(activeMatch.id);
    if ("error" in result) {
      setMatchError(result.error);
      setTimeout(() => setMatchError(null), 4000);
    } else {
      setActiveMatch(null);
    }
    setIsMatchBusy(false);
  };

  const runSend = async (action: () => Promise<ChatMessage>) => {
    if (!activeConvId) return;
    // Les deux conditions que la RLS impose à l'écriture, dans l'ordre où
    // elles se résolvent : payer, puis faire valider sa photo. Vérifiées ici
    // pour ouvrir directement le bon panneau au lieu d'un bandeau d'erreur.
    if (!canSendMessages) {
      setIsPremiumRequiredOpen(true);
      return;
    }
    if (!canInteract) {
      setIsVerificationRequiredOpen(true);
      return;
    }
    setSendError(null);
    try {
      const newMsg = await action();
      setMessages((prev) => [...prev, newMsg]);
      setConversations((prev) => moveConversationToTop(prev, activeConvId, { lastMessage: newMsg, updatedAt: new Date().toISOString() }));
    } catch (err) {
      if (err instanceof PremiumRequiredError) {
        setIsPremiumRequiredOpen(true);
        return;
      }
      if (err instanceof VerificationRequiredError) {
        setIsVerificationRequiredOpen(true);
        return;
      }
      setSendError(err instanceof Error ? err.message : "L'envoi a échoué.");
      setTimeout(() => setSendError(null), 4000);
    }
  };

  const handleSendMessage = (text: string) => runSend(() => messageService.sendMessage(activeConvId!, text));
  const handleSendFileAttachment = (payload: PendingFilePayload) => runSend(() => messageService.sendFileAttachment(activeConvId!, payload.file, payload.type));
  const handleSendVoiceMessage = async (payload: PendingVoicePayload) => {
    const targetId = pendingVoicesRef.current[0]?.conversationId ?? activeConvId;
    if (!targetId) return;
    // On retire la note en attente ici : en sortant avant le try, le finally
    // qui s'en charge normalement ne passe pas, et elle resterait affichée
    // indéfiniment « en cours d'envoi ».
    if (!canInteract) {
      setIsVerificationRequiredOpen(true);
      updatePendingVoices((prev) => prev.slice(1));
      return;
    }
    try {
      const newMsg = await messageService.sendVoiceMessage(targetId, payload.blob, payload.mimeType, payload.durationSeconds);
      if (activeConvIdRef.current === targetId) {
        setMessages((prev) => [...prev, newMsg]);
      } else {
        const cached = messageCacheRef.current.get(targetId);
        if (cached) messageCacheRef.current.set(targetId, [...cached, newMsg]);
      }
      setConversations((prev) => moveConversationToTop(prev, targetId, { lastMessage: newMsg, updatedAt: new Date().toISOString() }));
    } catch (err) {
      if (err instanceof PremiumRequiredError) setIsPremiumRequiredOpen(true);
      else if (err instanceof VerificationRequiredError) setIsVerificationRequiredOpen(true);
      else {
        setSendError(err instanceof Error ? err.message : "L'envoi a échoué.");
        setTimeout(() => setSendError(null), 4000);
      }
    } finally {
      updatePendingVoices((prev) => prev.slice(1));
    }
  };
  const handleVoiceSendStart = (durationSeconds: number) => {
    if (activeConvId) updatePendingVoices((prev) => [...prev, { conversationId: activeConvId, durationSeconds }]);
  };
  const handleVoiceSendFailed = () => updatePendingVoices((prev) => prev.slice(1));
  const pendingVoicesHere = pendingVoices.filter((voice) => voice.conversationId === activeConvId);

  const handleDeleteMessage = async (msgId: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== msgId));
    await messageService.deleteMessage(msgId);
  };

  const handleToggleFavoriteConversation = async () => {
    if (!activeConvId || !activeConv) return;
    const nextValue = !activeConv.isFavorite;
    setConversations((prev) => prev.map((c) => (c.id === activeConvId ? { ...c, isFavorite: nextValue } : c)));
    await messageService.toggleFavoriteConversation(activeConvId, nextValue);
    setIsHeaderMenuOpen(false);
  };

  const handleBlocked = () => {
    setConversations((prev) => prev.filter((c) => c.id !== activeConvId));
    setActiveConvId(null);
    setConversationInUrl(null);
  };

  const handleDeleteConversation = async () => {
    if (!activeConvId) return;
    setIsDeletingConv(true);
    await messageService.hideConversation(activeConvId);
    setConversations((prev) => prev.filter((c) => c.id !== activeConvId));
    setActiveConvId(null);
    setConversationInUrl(null);
    setIsDeletingConv(false);
    setIsDeleteConvOpen(false);
  };

  // Restriction paywall (compte EXPIRED, jamais FREE) : remplace tout le
  // panneau, pas seulement la bannière "Passe Premium" ci-dessous qui laisse
  // volontairement lire les messages pour un compte FREE — cf. plan paywall §6.
  if (profile.subscription_status === "EXPIRED" && !profile.is_staff) {
    return (
      <div className="w-full pb-16 select-none">
        <AccessExpiredState feature="messages" />
      </div>
    );
  }

  return (
    <div className={cn("space-y-4 w-full select-none", isMobileChatOpen ? "pb-0" : "pb-16")}>
      {/* Titre + sous-titre — masqués sur mobile une fois une discussion ouverte (plein écran). */}
      <PageHeader
        title="Messages"
        description="Tes discussions privées avec les membres."
        className={cn(isMobileChatOpen && "hidden md:flex")}
      />

      {/*
        Une fois une conversation ouverte sur mobile, la barre de nav du bas
        et le padding qui lui était réservé disparaissent (bottom-nav.tsx,
        app-shell.tsx) — on récupère ici cet espace en réduisant d'autant la
        hauteur soustraite (13rem -> 6rem, header d'app 4rem + marges), pour
        que la discussion occupe vraiment tout l'écran disponible, comme
        WhatsApp. Desktop conserve la mise en page à deux colonnes d'origine,
        avec sa carte bordée — sur mobile, la liste est à plat, sans carte,
        comme le CustomScrollView de l'app native (messages_body.dart).
      */}
      <div
        className={cn(
          "min-h-[520px] md:bg-card md:border md:border-border/40 md:rounded-[18px] overflow-hidden flex",
          // Discussion ouverte sur mobile : plein écran (le header de l'app est masqué, cf. AppShell).
          isMobileChatOpen ? "h-dvh md:h-[calc(100dvh-13rem)]" : "h-[calc(100dvh-13rem)]"
        )}
      >
        <div
          className={cn(
            "w-full md:w-80 md:border-r md:border-border/40 flex flex-col md:bg-card shrink-0 transition-all duration-200",
            isMobileChatOpen ? "hidden md:flex" : "flex"
          )}
        >
          <div className="pb-3 md:p-4 md:border-b md:border-border/40 space-y-3">
            <h2 className="hidden md:block text-sm font-semibold text-foreground tracking-tight">Discussions ({conversations.length})</h2>
            <SearchInput
              placeholder="Rechercher une discussion..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery("")}
              className="text-sm md:text-xs h-11 md:h-9 bg-card md:bg-secondary/60 rounded-full border border-border/50 md:border-transparent"
            />
          </div>

          {/* Mobile : liste groupée (un fond blanc, des séparateurs) ; ordinateur : colonne à plat. */}
          <div className="flex-1 overflow-y-auto md:p-2 md:space-y-0.5">
            {isLoadingConvs && (
              <div className="bg-card md:bg-transparent rounded-[16px] border border-border/50 md:border-0 divide-y divide-border/50 md:divide-y-0">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3 md:px-3">
                    <Skeleton className="h-10 w-10 rounded-full shrink-0" />
                    <div className="space-y-2 flex-1">
                      <Skeleton className="h-3.5 w-3/4" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!isLoadingConvs && filteredConversations.length === 0 && (
              <EmptyState
                icon={<MessageSquare size={20} />}
                title="Aucune conversation"
                description="Envoie un message depuis un profil dans Découvrir pour démarrer une discussion."
              />
            )}

            {!isLoadingConvs && filteredConversations.length > 0 && (
              <div className="bg-card rounded-[16px] border border-border/50 divide-y divide-border/50 overflow-hidden md:bg-transparent md:border-0 md:rounded-none md:divide-y-0 md:overflow-visible md:space-y-0.5">
                {filteredConversations.map((conv) => (
                  <ConversationListItem key={conv.id} conversation={conv} isActive={conv.id === activeConvId} onSelect={() => handleSelectConversation(conv.id)} />
                ))}
              </div>
            )}
          </div>
        </div>

        <div
          className={cn(
            "flex-1 flex flex-col min-w-0 bg-background transition-all duration-200",
            !isMobileChatOpen ? "hidden md:flex" : "flex"
          )}
        >
          {activeConv ? (
            <>
              <div className="relative z-20 flex items-center justify-between px-3 md:px-5 h-[calc(4rem+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)] md:h-16 md:pt-0 bg-card border-b border-border/40 shrink-0">
                <div className="flex items-center gap-3">
                  <button onClick={handleBackToList} className="p-2 text-muted-foreground hover:text-foreground md:hidden rounded-full hover:bg-secondary">
                    <ArrowLeft size={18} />
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsProfileOptionsOpen(true)}
                    className="flex items-center gap-3 min-w-0 rounded-[14px] -mx-1.5 -my-1 px-1.5 py-1 hover:bg-secondary/70 active:scale-[0.98] transition-all"
                  >
                    <Avatar
                      size="md"
                      src={activeConv.participant.avatarUrl}
                      fallback={activeConv.participant.firstName.charAt(0)}
                      isVerified={activeConv.participant.badges.some((b) => b.code === "VERIFIED_FAITH")}
                      isOnline={activeConv.isOnline}
                    />

                    <div className="flex flex-col items-start min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-semibold text-foreground tracking-tight truncate">
                          {activeConv.participant.firstName} {activeConv.participant.lastName}
                        </span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">
                        {otherIsTyping ? "est en train d'écrire..." : activeConv.isOnline ? "En ligne" : activeConv.lastSeen ? `Vu le ${activeConv.lastSeen}` : "Hors ligne"}
                      </span>
                    </div>
                  </button>
                </div>

                <div className="relative">
                  <button
                    onClick={() => setIsHeaderMenuOpen(!isHeaderMenuOpen)}
                    className="p-2 text-muted-foreground hover:text-foreground hover:bg-secondary rounded-full transition-colors"
                  >
                    <MoreVertical size={18} />
                  </button>
                  {isHeaderMenuOpen && (
                    <>
                      <div className="fixed inset-0 z-40" onClick={() => setIsHeaderMenuOpen(false)} />
                      <div className="absolute right-0 mt-1 w-56 p-1.5 bg-card border border-border/40 rounded-[14px] z-50 text-xs">
                        <button
                          onClick={handleToggleFavoriteConversation}
                          className="w-full flex items-center gap-2 px-3 py-2 text-foreground hover:bg-secondary rounded-lg"
                        >
                          <Bookmark size={14} className={cn(activeConv.isFavorite && "fill-current text-accent")} />
                          {activeConv.isFavorite ? "Retirer des favoris" : "Marquer comme important"}
                        </button>
                        <button
                          onClick={() => {
                            setIsReportOpen(true);
                            setIsHeaderMenuOpen(false);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-foreground hover:bg-secondary rounded-lg"
                        >
                          <Flag size={14} /> Signaler cette personne
                        </button>
                        <button
                          onClick={() => {
                            setIsDeleteConvOpen(true);
                            setIsHeaderMenuOpen(false);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-foreground hover:bg-secondary rounded-lg"
                        >
                          <Trash2 size={14} /> Supprimer la discussion
                        </button>
                        <button
                          onClick={() => {
                            setIsBlockOpen(true);
                            setIsHeaderMenuOpen(false);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-destructive hover:bg-destructive/10 rounded-lg"
                        >
                          <Ban size={14} /> Bloquer
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {activeConv.status === "PENDING" ? (
                <div className="flex-1 flex items-center justify-center p-6">
                  <div className="max-w-sm w-full text-center space-y-4">
                    <div className="mx-auto w-14 h-14 rounded-full bg-accent-subtle flex items-center justify-center">
                      <MessageSquare size={22} className="text-accent" />
                    </div>
                    {activeConv.initiatedByMe ? (
                      <>
                        <p className="text-sm font-semibold text-foreground">Invitation envoyée à {activeConv.participant.firstName}</p>
                        <p className="text-xs text-muted-foreground">
                          Vous pourrez échanger dès que {activeConv.participant.firstName} aura accepté ton invitation à discuter.
                        </p>
                        <div className="pt-2">
                          <Button variant="outline" size="sm" onClick={handleCancelInvitation} isLoading={isInviteBusy}>
                            Annuler l&apos;invitation
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="text-sm font-semibold text-foreground">{activeConv.participant.firstName} souhaite discuter avec toi</p>
                        <p className="text-xs text-muted-foreground">
                          Accepte l&apos;invitation pour commencer à échanger des messages en toute confidentialité.
                        </p>
                        <div className="flex items-center justify-center gap-2 pt-2">
                          <Button variant="ghost" size="sm" onClick={handleDeclineInvitation} isLoading={isInviteBusy}>
                            Refuser
                          </Button>
                          <Button size="sm" onClick={handleAcceptInvitation} isLoading={isInviteBusy}>
                            Accepter l&apos;invitation
                          </Button>
                        </div>
                      </>
                    )}
                    {sendError && <p className="text-xs text-destructive">{sendError}</p>}
                  </div>
                </div>
              ) : (
                <>
                  {!activeConv.isSystemBroadcast && matchError && (
                    <div className="mx-4 mt-3 flex items-center gap-2 p-2.5 rounded-[12px] bg-destructive/10 border border-destructive/30 text-xs text-destructive">
                      <AlertCircle size={14} className="shrink-0" />
                      {matchError}
                    </div>
                  )}

                  {activeConv.isSystemBroadcast ? null : activeMatch?.status === "ACCEPTED" ? (
                    <div className="mx-4 mt-3 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-accent-subtle/60 border border-accent/20 text-xs text-foreground">
                      <span className="flex items-center gap-1.5 font-medium">
                        <Heart size={14} className="fill-current text-accent shrink-0" /> Vous êtes en couple sur Agapeo !
                      </span>
                      <button
                        type="button"
                        onClick={handleCancelMatch}
                        disabled={isMatchBusy}
                        className="shrink-0 text-xs font-semibold text-destructive hover:underline"
                      >
                        Annuler le match
                      </button>
                    </div>
                  ) : activeMatch?.status === "PENDING" && activeMatch.recipient_id === user.id ? (
                    <div className="mx-4 mt-3 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-accent-subtle/60 border border-accent/20 text-xs text-foreground">
                      <span className="flex items-center gap-1.5 font-medium">
                        <Heart size={14} className="text-accent shrink-0" /> {activeConv.participant.firstName} te propose un match !
                      </span>
                      <div className="flex items-center gap-3 shrink-0">
                        <button type="button" onClick={() => handleRespondToMatch(false)} disabled={isMatchBusy} className="text-xs font-semibold text-muted-foreground hover:underline">
                          Refuser
                        </button>
                        <button type="button" onClick={() => setIsMatchAcceptConfirmOpen(true)} disabled={isMatchBusy} className="text-xs font-semibold text-primary hover:underline">
                          Accepter
                        </button>
                      </div>
                    </div>
                  ) : activeMatch?.status === "PENDING" ? (
                    <div className="mx-4 mt-3 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-secondary/60 border border-border/40 text-xs text-muted-foreground">
                      <span>En attente de la réponse de {activeConv.participant.firstName}...</span>
                      <button type="button" onClick={handleCancelMatch} disabled={isMatchBusy} className="shrink-0 text-xs font-semibold text-destructive hover:underline">
                        Annuler
                      </button>
                    </div>
                  ) : !profile.is_matched ? (
                    <div className="mx-4 mt-3 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-secondary/40 border border-border/40 text-xs text-foreground">
                      <span>Vous vous sentez prêts à passer à l&apos;étape suivante ?</span>
                      <button
                        type="button"
                        onClick={() => setIsMatchRequestConfirmOpen(true)}
                        disabled={isMatchBusy}
                        className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-primary-foreground bg-primary hover:opacity-95 rounded-full px-3 py-1.5"
                      >
                        <Heart size={12} /> Matcher
                      </button>
                    </div>
                  ) : null}

                  <div ref={messagesContainerRef} onScroll={handleMessagesScroll} className="flex-1 overflow-y-auto px-3 py-3 md:p-4">
                    {isLoadingMessages ? (
                      <div className="space-y-3 p-4">
                        <Skeleton className="h-10 w-2/3 rounded-[14px]" />
                        <Skeleton className="h-12 w-1/2 ml-auto rounded-[14px]" />
                        <Skeleton className="h-10 w-3/4 rounded-[14px]" />
                      </div>
                    ) : messages.length === 0 && pendingVoicesHere.length === 0 ? (
                      <EmptyState icon={<MessageSquare size={24} />} title="Aucun message" description="Envoie le premier message de cette conversation." />
                    ) : (
                      <div ref={messagesContentRef} className="space-y-1">
                        {messages.map((msg) => (
                          <MessageBubble
                            key={msg.id}
                            message={msg}
                            isCurrentUser={msg.senderId === user.id}
                            onDeleteMessage={handleDeleteMessage}
                            senderAvatarUrl={msg.senderId === user.id ? profile.avatar_url ?? undefined : activeConv.participant.avatarUrl}
                            senderAvatarFallback={msg.senderId === user.id ? profile.first_name?.charAt(0) : activeConv.participant.firstName.charAt(0)}
                          />
                        ))}
                        {pendingVoicesHere.map((voice, i) => (
                          <PendingVoiceBubble key={`pending-voice-${i}`} durationSeconds={voice.durationSeconds} />
                        ))}
                        <div ref={messagesEndRef} />
                      </div>
                    )}
                  </div>

                  {sendError && (
                    <div className="mx-4 mb-2 flex items-center gap-2 p-2.5 rounded-[12px] bg-destructive/10 border border-destructive/30 text-xs text-destructive">
                      <AlertCircle size={14} className="shrink-0" />
                      {sendError}
                    </div>
                  )}

                  {activeConv.isSystemBroadcast ? (
                    <div className="mx-4 mb-4 flex flex-col items-center gap-2 p-4 rounded-[14px] bg-secondary/50 border border-border/40 text-center">
                      <p className="text-xs text-muted-foreground">
                        Message automatique de l&apos;équipe Agapeo : tu ne peux pas répondre directement ici.
                      </p>
                      {!canSendMessages && (
                        <Link href="/premium" className="text-xs font-semibold text-primary hover:underline">
                          Voir les offres Premium
                        </Link>
                      )}
                    </div>
                  ) : (
                    <>
                      {!canSendMessages && (
                        <div className="mx-4 mb-2 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-accent-subtle/60 border border-accent/20 text-xs text-foreground">
                          <span>Passe Premium pour répondre à tes messages.</span>
                          <button
                            type="button"
                            onClick={() => setIsPremiumRequiredOpen(true)}
                            className="shrink-0 text-xs font-semibold text-primary hover:underline"
                          >
                            Découvrir
                          </button>
                        </div>
                      )}

                      {canSendMessages && !canInteract && (
                        <div className="mx-4 mb-2 flex items-center justify-between gap-3 p-3 rounded-[14px] bg-accent-subtle/60 border border-accent/20 text-xs text-foreground">
                          <span>
                            Ton abonnement est bien actif : il ne manque que la validation de ta photo pour écrire.
                            {profile.subscription_hold_days !== null ? " Tes jours ne s'écoulent pas en attendant." : ""}
                          </span>
                          <button
                            type="button"
                            onClick={() => setIsVerificationRequiredOpen(true)}
                            className="shrink-0 text-xs font-semibold text-primary hover:underline"
                          >
                            Valider
                          </button>
                        </div>
                      )}

                      <ChatInputBar
                        disabled={!canSendMessages || !canInteract}
                        disabledReason={
                          !canSendMessages
                            ? "Passe Premium pour écrire ici."
                            : "Fais valider ta photo de profil pour pouvoir écrire."
                        }
                        onSendMessage={handleSendMessage}
                        onSendFileAttachment={handleSendFileAttachment}
                        onSendVoiceMessage={handleSendVoiceMessage}
                        onVoiceSendStart={handleVoiceSendStart}
                        onVoiceSendFailed={handleVoiceSendFailed}
                        onTyping={handleTyping}
                      />
                    </>
                  )}
                </>
              )}
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center">
              {!isLoadingConvs && conversations.length === 0 ? (
                <EmptyState
                  icon={<MessageSquare size={28} />}
                  title="Pas encore de messages"
                  description={
                    isProfileComplete(profile)
                      ? "Explore Découvrir et lance la conversation avec un profil qui t'intéresse."
                      : "Complète ton profil pour être visible dans Découvrir et commencer à recevoir des messages."
                  }
                  action={
                    <Link
                      href={isProfileComplete(profile) ? "/discover" : "/onboarding"}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary-foreground bg-primary hover:opacity-95 transition-opacity rounded-full px-4 py-2"
                    >
                      {isProfileComplete(profile) ? "Aller à Découvrir" : "Compléter mon profil"}
                    </Link>
                  }
                />
              ) : (
                <EmptyState
                  icon={<MessageSquare size={28} />}
                  title={isLoadingConvs ? "Chargement..." : "Sélectionne une discussion"}
                  description="Choisis un interlocuteur dans la liste de gauche pour échanger."
                />
              )}
            </div>
          )}
        </div>
      </div>

      {activeConv && (
        <>
          <ReportModal isOpen={isReportOpen} onClose={() => setIsReportOpen(false)} targetType="PROFILE" targetId={activeConv.participant.id} />

          <Modal
            isOpen={isProfileOptionsOpen}
            onClose={() => setIsProfileOptionsOpen(false)}
            title={`${activeConv.participant.firstName} ${activeConv.participant.lastName}`}
            maxWidth="sm"
          >
            <div className="space-y-2">
              {activeConv.participant.avatarUrl && (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full justify-start"
                  leftIcon={<ImageIcon size={16} />}
                  onClick={() => {
                    setIsProfileOptionsOpen(false);
                    setIsAvatarLightboxOpen(true);
                  }}
                >
                  Voir la photo de profil
                </Button>
              )}
              <Button
                type="button"
                variant="primary"
                className="w-full justify-start"
                leftIcon={<UserRound size={16} />}
                onClick={() => router.push(`/profile/${activeConv.participant.id}`)}
              >
                Voir le profil complet
              </Button>
            </div>
          </Modal>

          <ImageLightbox
            src={isAvatarLightboxOpen ? activeConv.participant.avatarUrl || null : null}
            alt={`${activeConv.participant.firstName} ${activeConv.participant.lastName}`}
            onClose={() => setIsAvatarLightboxOpen(false)}
          />
          <BlockConfirmModal
            isOpen={isBlockOpen}
            onClose={() => setIsBlockOpen(false)}
            blockedProfileId={activeConv.participant.id}
            blockedProfileName={activeConv.participant.firstName}
            onBlocked={handleBlocked}
          />
          <Modal
            isOpen={isDeleteConvOpen}
            onClose={() => setIsDeleteConvOpen(false)}
            title="Supprimer cette discussion ?"
            description="Elle disparaît de ta liste. Si un nouveau message est échangé, elle réapparaît automatiquement."
            footer={
              <>
                <Button variant="ghost" size="sm" onClick={() => setIsDeleteConvOpen(false)} disabled={isDeletingConv}>
                  Annuler
                </Button>
                <Button variant="destructive" size="sm" onClick={handleDeleteConversation} isLoading={isDeletingConv}>
                  Supprimer
                </Button>
              </>
            }
          >
            <></>
          </Modal>

          <Modal
            isOpen={isMatchRequestConfirmOpen}
            onClose={() => setIsMatchRequestConfirmOpen(false)}
            title={`Proposer un match à ${activeConv.participant.firstName}`}
            maxWidth="sm"
          >
            <div className="flex flex-col items-center text-center gap-3 py-2">
              <div className="p-3 rounded-full bg-primary/10 text-primary">
                <Heart size={24} />
              </div>
              <p className="text-sm text-foreground">
                En proposant un match, tu indiques vouloir démarrer une relation sérieuse avec {activeConv.participant.firstName}.{" "}
                {activeConv.participant.firstName} devra accepter à son tour. Une fois confirmé : vos deux profils disparaissent de Découvrir, vous
                recevez chacun un email avec des conseils et une prière pour la suite, et vous ne pourrez plus proposer de match à quelqu&apos;un
                d&apos;autre tant que celui-ci est actif : tu pourras toujours l&apos;annuler plus tard.
              </p>
              {/* Empilés : la modale reste étroite (maxWidth="sm") quel que
                  soit l'écran — deux boutons côte à côte forceraient
                  "Proposer le match" à passer sur 2 lignes. */}
              <div className="flex flex-col gap-2.5 w-full pt-2">
                <Button variant="primary" className="w-full" onClick={handleRequestMatch} isLoading={isMatchBusy} leftIcon={<Heart size={15} />}>
                  Proposer le match
                </Button>
                <Button variant="outline" className="w-full" onClick={() => setIsMatchRequestConfirmOpen(false)} disabled={isMatchBusy}>
                  Annuler
                </Button>
              </div>
            </div>
          </Modal>

          <Modal
            isOpen={isMatchAcceptConfirmOpen}
            onClose={() => setIsMatchAcceptConfirmOpen(false)}
            title={`Accepter le match de ${activeConv.participant.firstName}`}
            maxWidth="sm"
          >
            <div className="flex flex-col items-center text-center gap-3 py-2">
              <div className="p-3 rounded-full bg-primary/10 text-primary">
                <Heart size={24} />
              </div>
              <p className="text-sm text-foreground">
                En acceptant, {activeConv.participant.firstName} et toi serez officiellement en couple sur Agapeo : vos deux profils disparaissent
                de Découvrir, vous recevez chacun un email avec des conseils pour la suite de votre relation, et vous ne pourrez plus matcher avec
                quelqu&apos;un d&apos;autre tant que ce match est actif. Tu pourras toujours l&apos;annuler plus tard si besoin.
              </p>
              {/* Empilés, même raison que la modale de proposition de match ci-dessus. */}
              <div className="flex flex-col gap-2.5 w-full pt-2">
                <Button
                  variant="primary"
                  className="w-full"
                  onClick={() => handleRespondToMatch(true)}
                  isLoading={isMatchBusy}
                  leftIcon={<Heart size={15} />}
                >
                  Confirmer le match
                </Button>
                <Button variant="outline" className="w-full" onClick={() => setIsMatchAcceptConfirmOpen(false)} disabled={isMatchBusy}>
                  Pas encore
                </Button>
              </div>
            </div>
          </Modal>
        </>
      )}
      <PremiumRequiredModal
        isOpen={isPremiumRequiredOpen}
        onClose={() => setIsPremiumRequiredOpen(false)}
        reason="répondre à ce message"
      />
      <VerificationRequiredModal
        isOpen={isVerificationRequiredOpen}
        onClose={() => setIsVerificationRequiredOpen(false)}
        reason="envoyer des messages"
      />
    </div>
  );
}

export default function MessagesPage() {
  return (
    <Suspense fallback={<div className="h-[calc(100dvh-13rem)] min-h-[520px] bg-card border border-border/60 rounded-[18px] animate-pulse" />}>
      <MessagesPageContent />
    </Suspense>
  );
}
