# Piloto modo sombra: AvisaAPI x gateway próprio (WuzAPI)

Objetivo: descobrir se a AvisaAPI perde mensagens (ex.: foto #treino de 02/12/2026 06:49 que nunca chegou).

Como funciona: o WhatsApp aceita até 4 aparelhos no mesmo número. O WuzAPI (código aberto, motor whatsmeow,
o mesmo da AvisaAPI) entra como mais um aparelho do número do bot e repassa as mensagens para
`/webhook/sombra`, que **só registra** id, grupo, tipo e horários na tabela `gateway_sombra` (sem texto,
telefone ou foto; apaga em 14 dias). Nenhuma resposta sai por ele. A entrada da AvisaAPI registra o mesmo,
e o relatório mostra o que só um dos dois recebeu.

```bash
cd /opt/bots-whatsapp
bash scripts/instalar-servidor.sh          # atualiza o núcleo (cria a tabela)
bash scripts/sombra.sh ligar 55DDDNUMERO   # mostra o código; digite no celular do bot
bash scripts/sombra.sh status
bash scripts/sombra.sh relatorio 7         # depois de alguns dias
bash scripts/sombra.sh desligar            # fim do piloto
```

No celular do número do bot: WhatsApp > Aparelhos conectados > Conectar aparelho > "Conectar com número de
telefone". Se o código não vier, `bash scripts/sombra.sh qr` gera um QR em `logs/sombra-qr.html`.
