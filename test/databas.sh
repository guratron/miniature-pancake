#!/bin/bash
# Testar databasreglerna via REST, som en angripare eller användare skulle nå dem.
B=http://localhost:4400; n=0; f=0
tok() { curl -s "$B/auth/v1/token" -d "{\"email\":\"$1\",\"password\":\"hemligt\"}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])'; }
rq() { local t=$1 m=$2 p=$3 d=$4; curl -s -w '|%{http_code}' -X "$m" "$B/rest/v1/$p" -H 'content-type: application/json' -H 'prefer: return=representation' ${t:+-H "authorization: Bearer $t"} ${d:+-d "$d"}; }
is() { n=$((n+1)); if [[ "$2" =~ $3 ]]; then echo "OK  $1"; else f=$((f+1)); echo "FEL $1: $2"; fi; }
G=$(tok g@test); A=$(tok a@test); X=$(tok x@test); U=00000000-0000-0000-0000-00000000000
sel='select=id,due,done_on,rev,start_on'
is "medlem skapar" "$(rq $G POST "tasks?$sel" '{"id":"t1","title":"T","every":1,"unit":"month","due":"2026-01-10"}')" '\|201$'
for t in tasks members entries events feedback manuals voice; do
  is "anonym läser $t" "$(rq '' GET $t)" '\|401$'
  is "utomstående läser $t" "$(rq $X GET "$t?select=$([ $t = members ] && echo name || echo id)")" '^\[\]\|200$|\|403$'
done
is "utomstående skapar" "$(rq $X POST "tasks?$sel" '{"id":"x1","title":"T"}')" '\|403$'
is "utomstående ändrar" "$(rq $X PATCH "tasks?id=eq.t1&$sel" '{"title":"hack"}')" '^\[\]\|200$'
is "utomstående bockar av" "$(rq $X POST rpc/complete_task '{"p_id":"t1","p_rev":1,"p_on":"2026-01-20"}')" '\|403$'
is "anonym bockar av" "$(rq '' POST rpc/complete_task '{"p_id":"t1","p_rev":1,"p_on":"2026-01-20"}')" '\|401$'
is "utomstående ger feedback" "$(rq $X POST feedback "{\"body\":\"x\",\"user_id\":\"${U}3\"}")" '\|403$'
is "utomstående blir medlem" "$(rq $X POST members "{\"name\":\"X\",\"user_id\":\"${U}3\"}")" '\|403$'
is "medlem läser events" "$(rq $G GET events)" '\|403$'
is "medlem ändrar base" "$(rq $G PATCH "tasks?id=eq.t1&$sel" '{"base":{}}')" '\|403$'
is "medlem raderar rad" "$(rq $G DELETE "tasks?id=eq.t1&$sel")" '\|403$'
is "anteckning i annans namn" "$(rq $G POST 'entries?select=id' "{\"task_id\":\"t1\",\"kind\":\"note\",\"body\":\"x\",\"user_id\":\"${U}2\"}")" '\|403$'
is "falsk avbockning" "$(rq $G POST 'entries?select=id' "{\"task_id\":\"t1\",\"kind\":\"done\",\"user_id\":\"${U}1\"}")" '\|403$'
E=$(rq $G POST rpc/complete_task '{"p_id":"t1","p_rev":1,"p_on":"2026-01-20"}'); is "bocka av" "$E" '\|200$'
is "nästa från gjort-datum" "$(rq $G GET "tasks?id=eq.t1&$sel")" '"due":"2026-02-20"'
is "dubbel avbockning" "$(rq $A POST rpc/complete_task '{"p_id":"t1","p_rev":1,"p_on":"2026-01-20"}')" 'changed.*\|400$'
is "ångra" "$(rq $A POST rpc/undo_done "{\"p_entry\":${E%|*}}")" '\|204$'
is "datum åter" "$(rq $G GET "tasks?id=eq.t1&$sel")" '"due":"2026-01-10"'
rq $G POST "tasks?$sel" '{"id":"t2","title":"Service","every":1,"unit":"year","anchor":"fixed","due":"2025-10-01","start_on":"2025-10-01"}' >/dev/null
rq $G PATCH "tasks?id=eq.t2&$sel" '{"due":"2025-11-15"}' >/dev/null
rq $G POST rpc/complete_task '{"p_id":"t2","p_rev":2,"p_on":"2025-11-10"}' >/dev/null
is "fast datum överlever uppskjutning" "$(rq $G GET "tasks?id=eq.t2&$sel")" '"due":"2026-10-01"'
is "framtida datum" "$(rq $G POST rpc/complete_task '{"p_id":"t2","p_rev":3,"p_on":"2099-01-01"}')" '\|400$'
is "medlem lägger till manual" "$(rq $G POST 'manuals?select=id' '{"id":"m1","title":"Ugn"}')" '\|201$'
is "medlem ändrar base på manual" "$(rq $G PATCH 'manuals?id=eq.m1&select=id' '{"base":{}}')" '\|403$'
is "utomstående lägger till manual" "$(rq $X POST 'manuals?select=id' '{"id":"m2","title":"x"}')" '\|403$'
is "utomstående ändrar manual" "$(rq $X PATCH 'manuals?id=eq.m1&select=id' '{"title":"x"}')" '^\[\]\|200$'
is "medlem talar in" "$(rq $G POST 'voice?select=id' "{\"audio_path\":\"a.webm\",\"user_id\":\"${U}1\"}")" '\|201$'
is "i annans namn" "$(rq $G POST 'voice?select=id' "{\"audio_path\":\"b.webm\",\"user_id\":\"${U}2\"}")" '\|403$'
is "utomstående raderar röst" "$(rq $X DELETE 'voice?audio_path=eq.a.webm&select=id')" '^\[\]\|200$'
is "medlem raderar röst" "$(rq $A DELETE 'voice?audio_path=eq.a.webm&select=id')" '"id".*\|200$'
is "ping anonymt" "$(rq '' POST rpc/ping '{}')" '^1\|200$'
echo "$((n-f)) av $n"; [ $f = 0 ]
