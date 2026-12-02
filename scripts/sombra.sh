#!/usr/bin/env bash
# Piloto "modo sombra": liga um gateway próprio (WuzAPI) ao número do bot como mais um aparelho
# e compara, mensagem por mensagem, o que chega por ele e pela AvisaAPI. Ele NÃO responde nada nos grupos.
#
#   bash scripts/sombra.sh ligar 5511999990000   # sobe o WuzAPI e mostra o código para conectar o número
#   bash scripts/sombra.sh qr                    # alternativa ao código: gera o QR em logs/sombra-qr.html
#   bash scripts/sombra.sh status                # está conectado?
#   bash scripts/sombra.sh relatorio [dias]      # compara AvisaAPI x WuzAPI (padrão: 7 dias)
#   bash scripts/sombra.sh desligar              # desconecta o aparelho e para o WuzAPI
set -euo pipefail
cd "$(dirname "$0")/.."

env_get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
env_set() { # grava no .env só se ainda não existir
  if [ -z "$(env_get "$1")" ]; then echo "$1=$2" >> .env; fi
}
psql_bots() { docker compose exec -T db psql -U bots -d bots -v ON_ERROR_STOP=1 "$@"; }

API=http://127.0.0.1:8080
admin() { curl -fsS -H "Authorization: $(env_get WUZAPI_ADMIN_TOKEN)" -H 'Content-Type: application/json' "$@"; }
user() { local t; t="$(env_get WUZAPI_USER_TOKEN)"; curl -fsS -H "Token: $t" -H "Authorization: $t" -H 'Content-Type: application/json' "$@"; }

esperar() {
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null -H "Authorization: $(env_get WUZAPI_ADMIN_TOKEN)" "$API/admin/users" 2>/dev/null; then return 0; fi
    sleep 2
  done
  echo "O WuzAPI não respondeu. Veja: docker compose logs --tail 50 wuzapi"; exit 1
}

case "${1:-}" in
  ligar)
    FONE="${2:-}"
    if [ -z "$FONE" ]; then echo "Uso: bash scripts/sombra.sh ligar <telefone do bot com DDI, só números>"; exit 1; fi
    env_set WUZAPI_ADMIN_TOKEN "$(openssl rand -hex 16)"
    env_set WUZAPI_USER_TOKEN "$(openssl rand -hex 16)"
    psql_bots -tAc "select 1 from pg_database where datname='wuzapi'" | grep -q 1 || psql_bots -c "create database wuzapi"
    docker compose --profile sombra up -d wuzapi
    esperar
    HOOK="http://app:3000/webhook/sombra?key=$(env_get WEBHOOK_SECRET)"
    if ! admin "$API/admin/users" | grep -q "$(env_get WUZAPI_USER_TOKEN)"; then
      admin -X POST "$API/admin/users" -d "{\"name\":\"sombra\",\"token\":\"$(env_get WUZAPI_USER_TOKEN)\",\"webhook\":\"$HOOK\",\"events\":\"Message\"}" >/dev/null
    fi
    user -X POST "$API/webhook" -d "{\"webhookURL\":\"$HOOK\"}" >/dev/null || true
    user -X POST "$API/session/connect" -d '{"Subscribe":["Message"],"Immediate":true}' >/dev/null || true
    sleep 3
    if user "$API/session/status" | grep -q '"loggedIn":true'; then echo "Já está conectado. Nada a fazer."; exit 0; fi
    echo "Pedindo código de conexão para $FONE..."
    RESP="$(user -X POST "$API/session/pairphone" -d "{\"Phone\":\"$FONE\"}" || true)"
    CODE="$(echo "$RESP" | grep -oE '"LinkingCode":"[^"]+"' | cut -d'"' -f4 || true)"
    if [ -n "$CODE" ]; then
      echo
      echo "  CÓDIGO: $CODE"
      echo
      echo "No celular do número do bot: WhatsApp > Aparelhos conectados > Conectar aparelho >"
      echo "\"Conectar com número de telefone\" e digite o código acima. Depois: bash scripts/sombra.sh status"
    else
      echo "Não consegui o código ($RESP). Use o QR: bash scripts/sombra.sh qr"
    fi
    ;;
  qr)
    mkdir -p logs
    QR="$(user "$API/session/qr" | grep -oE 'data:image/png;base64,[A-Za-z0-9+/=]+' || true)"
    if [ -z "$QR" ]; then echo "Sem QR agora (já conectado, ou rode 'ligar' antes)."; exit 1; fi
    echo "<img src=\"$QR\" style=\"width:400px\">" > logs/sombra-qr.html
    echo "QR salvo em /opt/bots-whatsapp/logs/sombra-qr.html. Copie para o computador e abra no navegador:"
    echo "  scp root@135.181.203.52:/opt/bots-whatsapp/logs/sombra-qr.html ."
    echo "Escaneie em WhatsApp > Aparelhos conectados > Conectar aparelho (o QR expira em ~1 min)."
    ;;
  status)
    user "$API/session/status"; echo
    ;;
  relatorio)
    DIAS="${2:-7}"
    case "$DIAS" in (*[!0-9]*|'') echo "dias deve ser um número"; exit 1;; esac
    echo "== Mensagens de grupo por gateway, por dia (últimos $DIAS dias; ignora os últimos 5 min) =="
    psql_bots -c "
      with janela as (select * from gateway_sombra where received_at > now() - interval '$DIAS days' and received_at < now() - interval '5 minutes'),
      ids as (select msg_id, bool_or(source='avisa') a, bool_or(source='wuzapi') w, max(msg_type) t, min(received_at) r from janela group by msg_id)
      select to_char(r at time zone 'America/Sao_Paulo','DD/MM') dia,
             count(*) filter (where a) avisa, count(*) filter (where w) wuzapi,
             count(*) filter (where w and not a) faltou_na_avisa, count(*) filter (where a and not w) faltou_no_wuzapi,
             count(*) filter (where w and not a and t='image') fotos_faltando_avisa
      from ids group by 1 order by 1;"
    echo "== Mensagens que só um dos dois recebeu =="
    psql_bots -c "
      select to_char(min(sent_at) at time zone 'America/Sao_Paulo','DD/MM HH24:MI:SS') enviada, max(msg_type) tipo,
             case when bool_or(source='avisa') then 'só AvisaAPI' else 'só WuzAPI' end chegou, chat_jid grupo, msg_id
      from gateway_sombra where received_at > now() - interval '$DIAS days' and received_at < now() - interval '5 minutes'
      group by msg_id, chat_jid having count(distinct source) = 1 order by 1 desc limit 50;"
    echo "== Fotos sem os bytes e atraso médio de chegada =="
    psql_bots -c "
      select source, count(*) filter (where msg_type='image') fotos, count(*) filter (where msg_type='image' and not has_media) fotos_sem_bytes,
             round(avg(extract(epoch from received_at - sent_at))::numeric, 1) atraso_medio_s
      from gateway_sombra where received_at > now() - interval '$DIAS days' group by 1;"
    ;;
  desligar)
    user -X POST "$API/session/logout" >/dev/null || true
    docker compose --profile sombra stop wuzapi
    echo "WuzAPI desconectado do número e parado. Os registros somem sozinhos em 14 dias."
    ;;
  *)
    sed -n 2,9p "$0"; exit 1;;
esac
