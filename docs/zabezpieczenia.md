# Zabezpieczenia panelu

Hasło → drugi krok (skan twarzy/palca, kod z aplikacji, kod z maila albo kod zapasowy) → panel.
Testy: `npm test` (w pamięci, bez łączenia z bazą).

## Zasady
- Sesja panelu trwa 12 h od zalogowania. Eksport i zmiany kont wymagają potwierdzenia z ostatnich 10 minut.
- Kod z maila otwiera panel i finanse, ale nie pozwala zmieniać zabezpieczeń. Reset hasła personelu: mail **oraz** skan, aplikacja lub kod zapasowy.
- Finanse: tylko osoby z tabeli `staffMembers` (Ola = `owner`, opiekun techniczny = `operator`). Wpisy wyłącznie z CLI, więc kolejny admin ich nie dostanie. Kont tych osób nie można zmienić ani usunąć w panelu.
- Role administratorów nadają i odbierają tylko te same osoby. Pozostali admini mogą usuwać najwyżej konta rodziców.
- Numer konta, termin i uwagę o płatnościach na stronie zmieniają tylko te same osoby, po potwierdzeniu. Przypomnień o płatności inni admini nie widzą.
- Limity prób są osobne dla znanych urządzeń, więc obca osoba nie zablokuje Oli jej telefonu ani komputera.
- Rodzic zobaczy zgłoszenia na nowym koncie dopiero po potwierdzeniu adresu e-mail.
- Właściciel projektu Convex może odczytać bazę z pominięciem panelu i rejestru. Konto Convex musi mieć włączone 2FA.

## Dla modułu bankowego (wątki 2 i 3)
| Potrzeba | Użyj |
|---|---|
| Dowolna funkcja z danymi banku | `await requireFinance(ctx)` jako pierwsza linia |
| Szczegóły przelewu (tytuł, nadawca), eksport | `await requireFinanceFresh(ctx)` w **mutacji** + `logAudit` (zapytania nie mogą zapisywać) |
| Każda zmiana, korekta, przypisanie | `logAudit(ctx, { user, action, target, details })` w tej samej mutacji; bez tytułów, nadawców i kwot |
| Operacje z CLI/crona | `logAudit(ctx, { action, ... })` bez `user` (aktor = „CLI") |
| Okienko potwierdzenia w UI | `const confirmed = useStepUp(); await confirmed(() => mutacja(...))` z `components/security/StepUp` |

`requirePayments` jest tylko dla dotychczasowego modułu płatności na czas wdrożenia — nie używać dla danych banku.
Nic bankowego w `siteSettings` (`settings.get` jest publiczne). Nowe akcje w rejestrze dopisz do `ACTION` w `app/admin/bezpieczenstwo/page.tsx`.
Każda nowa funkcja publiczna jest automatycznie sprawdzana w `convex/tests/permissions.test.ts`.

## Zmienne Convex
| Nazwa | Żywa strona | Próba |
|---|---|---|
| `SECURITY_SECRET` | losowe min. 32 znaki; **nie zmieniać** (unieważnia aplikacje i kody zapasowe) | ustawione |
| `WEBAUTHN_RP_ID` | `allswim.pl` | `localhost` |
| `WEBAUTHN_ORIGINS` | `https://allswim.pl,https://www.allswim.pl` | `http://localhost:3000` |
| `STAFF_MFA_REQUIRED` | `1` dopiero w kroku 7 | `1` |
| `TRIAL_MODE` | **nie ustawiać** | `1` (działa tylko bez `RESEND_API_KEY`) |

## Wdrożenie na żywą stronę bez odcięcia adminów
1. Kopia bazy (`npx convex export`). Ustaw trzy pierwsze zmienne. Sprawdź, że `RESEND_API_KEY` jest ustawiony, a `TRIAL_MODE` nie.
2. Backend, zaraz po nim frontend. Obecni admini działają jak dotąd i widzą zachętę do włączenia zabezpieczeń. Odśwież wszystkie otwarte karty panelu.
3. `npx convex run staff:report` — lista adminów i stan ich zabezpieczeń.
4. Operator: Bezpieczeństwo → kod z maila (to także próba prawdziwej wysyłki) → skan twarzy → kody zapasowe. Sprawdź logowanie na drugim urządzeniu, nie zamykając pierwszego.
5. Ola robi to samo. Od tej chwili jej konto zawsze wymaga drugiego kroku.
6. `npx convex run staff:grant '{"email":"…","role":"operator","reason":"…"}'` dla siebie i `"role":"owner"` dla Oli. Płatności i role zamykają się dla pozostałych kont.
7. Po kilku dniach `npx convex env set STAFF_MFA_REQUIRED 1` — drugi krok dla każdego admina.

**Wycofanie:**
- Przed krokiem 4 można wrócić do poprzedniej wersji backendu i frontendu.
- Od kroku 4 **nie cofaj samego frontendu**: stary panel nie ma ekranu drugiego kroku, więc odciąłby skonfigurowane osoby. Cofaj oba naraz.
- `npx convex env remove STAFF_MFA_REQUIRED` działa tylko na konta bez konfiguracji.
- Ktoś stracił telefon i kody albo ktoś obcy blokuje mu logowanie: po rozmowie telefonicznej `staff:recover`, potem „Nie pamiętam hasła” w ciągu 30 minut.

## Środowisko próbne
Osobny projekt Convex `allswim-proba` (`little-frog-920`), tylko zmyślone dane, bez klucza Resend — kody pokazują się na ekranie.
Start: `npx next build`, `npx next start -p 3000`. Na tej kopii roboczej `npx convex dev --once` trafia do próby; w głównym katalogu — na żywą bazę.
Next.js jest przypięty do 16.4.x: plik wersji 16.5.3 blokuje ochrona Windows na komputerze deweloperskim.
