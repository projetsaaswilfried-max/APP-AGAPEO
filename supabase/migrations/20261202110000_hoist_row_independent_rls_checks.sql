-- Même défaut que `profiles_select` (migration 20261202100000), sur cinq
-- autres règles de lecture : une fonction dont le résultat ne dépend pas de la
-- ligne y est appelée sans sous-requête scalaire, donc rejouée une fois par
-- ligne examinée.
--
-- `is_admin_or_moderator(uid)` et `has_premium_access(uid)` sont STABLE et
-- reçoivent toujours `auth.uid()`, jamais une colonne : leur valeur est donc
-- identique pour toutes les lignes d'une même requête. Les envelopper dans
-- `(select ...)` en fait un InitPlan évalué une seule fois. La transformation
-- ne peut pas changer le résultat — c'est la même valeur, calculée une fois au
-- lieu de N.
--
-- La plus coûteuse des cinq est `onboarding_events_select_staff` : son
-- prédicat est ENTIÈREMENT indépendant de la ligne, et pourtant la table
-- (215 661 lignes) totalisait 119 307 balayages complets à 84 297 lignes
-- chacun, soit ~10 milliards de lignes lues, pour 199 ms de moyenne et 2 % du
-- temps processeur de la base. Une fois la condition sortie de la boucle, un
-- membre non-équipe la tranche une fois pour toutes au lieu de parcourir la
-- table.
--
-- `profile_photos_select` est sur le chemin le plus chaud du produit (chaque
-- carte de profil affichée) : seul `is_blocked(auth.uid(), p.id)` y dépend de
-- la ligne et reste donc appelé tel quel, mais il n'est atteint qu'après les
-- deux conditions bon marché qui le précèdent.

alter policy onboarding_events_select_staff on public.onboarding_events
using ((select is_admin_or_moderator((select auth.uid()))));

alter policy profile_photos_select on public.profile_photos
using (
  profile_id = (select auth.uid())
  or (select is_admin_or_moderator((select auth.uid())))
  or (
    moderation_status = 'APPROVED'::photo_moderation_status
    and exists (
      select 1 from public.profiles p
      where p.id = profile_photos.profile_id
        and not p.is_invisible_profile
        and not is_blocked((select auth.uid()), p.id)
    )
  )
);

alter policy profile_likes_select on public.profile_likes
using (
  user_id = (select auth.uid())
  or (
    liked_profile_id = (select auth.uid())
    and (
      (select is_admin_or_moderator((select auth.uid())))
      or (select has_premium_access((select auth.uid())))
    )
  )
);

alter policy profile_views_select on public.profile_views
using (
  viewer_id = (select auth.uid())
  or (
    viewed_profile_id = (select auth.uid())
    and (
      (select is_admin_or_moderator((select auth.uid())))
      or (select has_premium_access((select auth.uid())))
    )
  )
);

alter policy verification_requests_select on public.verification_requests
using (
  user_id = (select auth.uid())
  or (select is_admin_or_moderator((select auth.uid())))
);
