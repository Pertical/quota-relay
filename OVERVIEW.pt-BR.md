# Quota Relay

Quando Claude, Codex, Antigravity ou outro agente para por limite de uso, o Quota Relay continua o mesmo agente após a renovação. Funciona assim que é instalado.

Se você tiver outra conta ou provedor com cota disponível, ele pode mover a tarefa para lá em vez de esperar. Quando a primeira conta voltar a ter cota, o agente original pode revisar o trabalho.

## O que você pode fazer

- **Deixar tarefas longas rodando.** O horário de renovação é lido da própria mensagem do provedor, e o agente é orientado a continuar assim que passar.
- **Ver o que está aguardando.** A tela Quota Relay lista cada agente parado com contagem regressiva e horário de retomada no desktop e no celular, com **Retomar**, **Abrir** e **Cancelar**. Os espaços de trabalho também exibem um selo de status na barra lateral, atualizado em tempo real.
- **Mover para outra conta.** Escolha provedores, modelos e ordem, ou toque em uma conta pronta na própria tela Quota Relay. Você também pode rodar `/handoff` (ou `/handoff provider/model`) em qualquer sessão ociosa ou usar a paleta de comandos. Um novo agente inicia no mesmo espaço de trabalho com um resumo do objetivo inicial e das instruções mais recentes.
- **Todos os nove idiomas do Paseo.** Rótulos, configurações, selos, erros, detalhes do histórico e comandos seguem o idioma do Paseo em inglês, chinês simplificado, japonês, coreano, espanhol, francês, português brasileiro, russo e árabe (com layout da direita para a esquerda).
- **Trazer o trabalho de volta.** O agente original revisa as alterações e depois o substituto é arquivado.
- **Recuperar de quedas de conexão.** Opcionalmente continua um agente cujo turno falhou porque a rede caiu.

## Configuração

Retomar após um limite não exige configuração. Todo o resto fica desativado até você ativar nas configurações do plugin. Requer Paseo 0.17 ou mais recente.

Para trocar de conta, ative **Trocar de conta em vez de esperar** e adicione contas na ordem de tentativa. Elas já devem estar configuradas como provedores no Paseo. Depois de adicionadas, você também pode ligar ou desligar **Transferências automáticas** na tela Quota Relay. Trocar consome a cota da outra conta.

No celular, o Quota Relay fica na barra lateral em **Plugins**. O Paseo pedirá permissão para executar o código do plugin em cada dispositivo.

## Configurações

- **Retomadas automáticas**: interruptor principal. Ativado por padrão.
- **Retomar também após falha de conexão**: tenta o mesmo agente novamente após cerca de 1, 3, 10 e 30 minutos. Nunca troca de conta.
- **Trocar de conta em vez de esperar** (**Transferências automáticas** na tela Quota Relay): move a tarefa para a próxima conta com cota.
- **Contas**: ordem de tentativa, modelo, nível de raciocínio e modo do agente. Contas esgotadas ou abaixo de 5% são puladas; sem dados de uso, assumem-se disponíveis.
- **Modo do agente** (por conta): modo de permissão do novo agente, como Bypass ou Auto, para que a transferência continue sem esperar confirmações. Sem escolha, vale o modo padrão do provedor.
- **Preferir a conta com mais cota**: usa os dados de uso do Paseo em vez da ordem da lista.
- **Máximo de transferências por tarefa**: uma por padrão.
- **Voltar à sessão original após a renovação**: envia automaticamente uma revisão para o agente original. Você também pode tocar em **Voltar** em qualquer tarefa movida.
- **Permitir ler a conversa anterior**, **Incluir a última mensagem do agente parado** e **Instruções extras**: adicionam mais contexto ao resumo.

## Quando ele age

- Envia um prompt para continuar em cerca de um minuto após a renovação informada, com até três tentativas por parada.
- Se a cota voltar mais cedo (renovação antecipada), continua nesse momento. Isso é detectado pelos dados de uso do Paseo ou quando outro agente conclui um turno na mesma conta e modelo. O uso do Antigravity só atualiza quando você pressiona **Atualizar** em Uso.
- Um limite curto sem horário de renovação aguarda dois minutos no mesmo agente e nunca troca de conta.
- Paradas por cobrança, crédito ou janela de contexto são ignoradas.
- Se um limite aparecer apenas no texto do próprio agente, ele pede confirmação antes de agir.
- Agentes auxiliares em segundo plano são ignorados. Subagentes são retomados, mas nunca substituídos.
- Se todas as contas estiverem sem cota ou faltar menos de 15 minutos para renovar, a tarefa aguarda.

## O que ele lê e envia

- Não lê credenciais, não faz chamadas de rede e não executa processos externos. Usa apenas a linha do tempo e os dados de uso que o Paseo já possui.
- O resumo de transferência vai para o provedor escolhido com o ID Paseo do agente parado, seus pedidos recentes, suas respostas às perguntas (com a última frase de cada pergunta), a pasta e os caminhos dos arquivos editados. Formatos de chaves e tokens são ocultados.
- A saída do agente parado só é enviada se você ativar uma das duas opções correspondentes. Com **Permitir ler a conversa anterior**, toda a conversa é acessível sem ocultação.
- O resumo de retorno vai para o provedor original com provedor e ID do substituto, pasta e arquivos editados, além da última mensagem ou acesso à conversa se essas opções estiverem ativas.
- Agendamentos, horários de renovação, transferências (até duas semanas) e histórico de 24 horas ficam no daemon, legíveis apenas pelo seu usuário. Os pedidos ocultados também ficam nos metadados Paseo do novo agente para transferências futuras.

## Limites

- A cota não pode ser checada antes, então uma retomada pode chegar cedo e contar como uma tentativa.
- A transferência inicia um novo agente a partir de um resumo, usando o modo escolhido para essa conta ou o modo de permissões padrão do novo provedor.
- Após reiniciar o daemon, as retomadas pendentes começam assim que um app Paseo se conecta.
- Cobre apenas o daemon onde está instalado. Instale em cada host desejado; a tela exibirá um seletor de host.
