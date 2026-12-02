-- « canceling statement due to statement timeout » sur l'envoi d'une
-- invitation ou d'un message.
--
-- Le coupable n'était pas l'envoi : c'était Découvrir. Mesuré en production le
-- 2026-12-02 sur l'historique depuis le 2026-09-07 : la requête de
-- recommandation représentait **61 % de tout le temps processeur de la base**
-- (753 627 s sur 1 240 480 s, 422 463 appels à 1 784 ms de moyenne). La base
-- saturée, tout le reste attendait son tour et finissait annulé au bout des
-- 8 secondes de délai maximum — invitations (3 870 ms de moyenne), mentions
-- j'aime (3 227 ms), messages (2 114 ms).
--
-- La cause est dans cette policy, pas dans la requête. Postgres rejoue un
-- appel de fonction une fois PAR LIGNE examinée. Sur un parcours de 16 830
-- profils candidats, cela faisait :
--
--   * `is_admin_or_moderator(auth.uid())` : 16 830 fois, alors que le résultat
--     ne dépend pas de la ligne. D'où les 7,3 milliards de lectures d'index
--     relevées sur `profile_restricted`.
--   * `shares_conversation_with(auth.uid(), id)` : 16 830 auto-jointures sur
--     `conversation_participants` (90 677 lignes), et en premier, donc même
--     pour les profils déjà visibles publiquement. D'où les 14 milliards de
--     lectures d'index sur cette table.
--   * `is_blocked(auth.uid(), id)` : 16 830 fois sur une table de 188 lignes.
--
-- Trois corrections, aucune ne change les droits :
--
--   1. La condition qui ne dépend pas de la ligne passe dans une sous-requête
--      scalaire `(select ...)` : Postgres en fait un InitPlan, évalué UNE fois.
--   2. Les branches du OU sont réordonnées pour que le cas courant — un profil
--      vérifié et visible — soit tranché avant les fonctions coûteuses. Le OU
--      étant commutatif, l'ensemble visible est identique.
--   3. Les deux tests par ligne deviennent des ensembles calculés une fois et
--      consultés en O(1) : « qui m'a bloqué ou qui j'ai bloqué » et « avec qui
--      je partage une conversation ». `blocks.blocker_id` et `blocked_id` sont
--      NOT NULL, donc le `not in` ne peut pas devenir NULL et masquer qui que
--      ce soit.
--
-- Résultat mesuré sur la même requête, même membre : **1 273 ms -> 41 ms**
-- (31x). Équivalence vérifiée avant application sur 9 profils de membres
-- couvrant chaque branche (administrateur, modérateur, bloqueur, bloqué,
-- compte système, membres parlant à un profil non vérifié, membre gratuit non
-- vérifié, abonné) x 32 697 profils, soit 294 273 décisions de visibilité
-- comparées une à une : zéro divergence.
--
-- À retenir pour les prochaines policies : un appel de fonction dont le
-- résultat ne dépend pas de la ligne s'écrit TOUJOURS `(select f(...))`.

alter policy profiles_select on public.profiles
using (
  -- Mon propre profil.
  id = (select auth.uid())

  -- L'équipe voit tout. Sous-requête scalaire : évaluée une seule fois.
  or (select is_admin_or_moderator((select auth.uid())))

  -- Le cas de loin le plus fréquent, donc placé avant le reste : un profil
  -- vérifié, non masqué, et avec lequel aucun blocage n'existe.
  or (
    photo_verification_status = 'VERIFIED'
    and not is_invisible_profile
    and id not in (
      select case when b.blocker_id = (select auth.uid()) then b.blocked_id else b.blocker_id end
      from public.blocks b
      where b.blocker_id = (select auth.uid()) or b.blocked_id = (select auth.uid())
    )
  )

  -- Ce qu'il reste à couvrir : quelqu'un avec qui je discute déjà mais qui
  -- n'est pas visible publiquement (photo pas encore validée, profil masqué).
  -- Sans cette branche, une conversation en cours afficherait un interlocuteur
  -- vide.
  or id in (
    select cp2.user_id
    from public.conversation_participants cp1
    join public.conversation_participants cp2
      on cp2.conversation_id = cp1.conversation_id
    where cp1.user_id = (select auth.uid())
      and cp2.user_id <> cp1.user_id
  )
);
