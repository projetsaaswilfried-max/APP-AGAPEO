-- Pourquoi un membre Premium voyait « Passe Premium » en essayant d'écrire.
--
-- `messages_insert` réunit quatre conditions dans un seul `with check` :
-- abonnement actif, photo validée, invitation acceptée, aucun blocage.
-- Postgres refuse l'insertion avec le même code générique (42501) quelle que
-- soit celle qui manque. Les clients ne pouvaient donc que deviner, et le web
-- devinait mal : il annonçait « Passe Premium » à des gens qui venaient de
-- payer et dont il ne manquait que la validation de la photo. Mesuré en
-- production le 2026-12-01 : 153 abonnés actifs, dont 59 bloqués par la
-- vérification (58 avec un paiement réussi) et 54 sans aucune conversation
-- acceptée — soit 113 abonnés sur 153 incapables d'écrire à qui que ce soit.
--
-- Ce déclencheur s'exécute AVANT le `with check` et nomme la cause réelle.
-- La policy RLS reste en place, inchangée : elle demeure la seule barrière de
-- sécurité, ce déclencheur n'ouvre aucun droit — il se contente d'expliquer
-- un refus qui aurait eu lieu de toute façon.
--
-- Décisif pour l'app mobile, qui lit Supabase en direct : elle reçoit
-- désormais la même phrase lisible que le web sans un seul changement de son
-- côté. Le `hint` porte un code stable pour que les clients puissent ouvrir
-- l'écran adapté (offres Premium, validation de photo) plutôt que d'analyser
-- du texte.

create or replace function public.explain_message_send_block()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_staff boolean;
  v_verification verification_status;
  v_subscription subscription_status;
  v_conversation_status conversation_status;
  v_other_participant uuid;
begin
  -- N'explique que ce qu'un membre tente pour lui-même. Les écritures du
  -- service (campagnes, diffusions de l'équipe, scripts) ont auth.uid() nul
  -- et passent sans aucun contrôle supplémentaire, comme avant.
  if auth.uid() is null or new.sender_id is distinct from auth.uid() then
    return new;
  end if;

  select p.is_staff, p.photo_verification_status, pr.subscription_status
    into v_is_staff, v_verification, v_subscription
  from profiles p
  left join profile_restricted pr on pr.id = p.id
  where p.id = new.sender_id;

  -- L'équipe et la modération écrivent partout : la policy les exempte déjà.
  if coalesce(v_is_staff, false) or is_admin_or_moderator(new.sender_id) then
    return new;
  end if;

  select cp.user_id into v_other_participant
  from conversation_participants cp
  where cp.conversation_id = new.conversation_id
    and cp.user_id <> new.sender_id
  limit 1;

  -- Un blocage passe avant tout le reste : inutile d'envoyer quelqu'un valider
  -- sa photo pour une conversation qui ne rouvrira pas.
  if v_other_participant is not null and is_blocked(new.sender_id, v_other_participant) then
    raise exception 'Tu ne peux plus échanger avec cette personne.'
      using hint = 'CONVERSATION_BLOCKED';
  end if;

  if v_subscription is distinct from 'ACTIVE' then
    raise exception 'Passe Premium pour envoyer des messages.'
      using hint = 'PREMIUM_REQUIRED';
  end if;

  if v_verification is distinct from 'VERIFIED' then
    raise exception 'Ton abonnement est bien actif : il ne manque que la validation de ta photo de profil pour pouvoir écrire.'
      using hint = 'VERIFICATION_REQUIRED';
  end if;

  select status into v_conversation_status from conversations where id = new.conversation_id;
  if v_conversation_status = 'DECLINED' then
    raise exception 'Cette invitation a été refusée : la conversation est close.'
      using hint = 'INVITATION_DECLINED';
  elsif v_conversation_status is distinct from 'ACCEPTED' then
    raise exception 'Vous pourrez échanger dès que l''invitation à discuter aura été acceptée.'
      using hint = 'INVITATION_PENDING';
  end if;

  return new;
end;
$$;

comment on function public.explain_message_send_block() is
  'Nomme la cause exacte d''un envoi de message refusé (abonnement, vérification, invitation, blocage) au lieu du 42501 générique de la RLS. N''accorde aucun droit : la policy messages_insert reste la seule barrière.';

drop trigger if exists messages_explain_send_block on public.messages;
create trigger messages_explain_send_block
  before insert on public.messages
  for each row execute function public.explain_message_send_block();
