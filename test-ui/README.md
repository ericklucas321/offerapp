# Testes de interface isolados

Executar na raiz do Offer App com Node >=24, Playwright e um navegador instalado:

```powershell
& C:/Users/user/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe test-ui/run.mjs
```

O runner procura primeiro uma instalação local de `playwright` e usa como alternativa o Playwright já fornecido pelo runtime Codex e Microsoft Edge em modo headless. Em outro ambiente, defina `OFFER_PLAYWRIGHT_PATH` para o caminho de `playwright/index.mjs` e `OFFER_BROWSER_CHANNEL` para o canal instalado (`chrome`, `msedge`, etc.). Não instala dependências nem navegadores.

Cada execução inicia o servidor HTTP real, a camada de aplicação real e SQLite em diretório temporário. O publisher retorna somente um grupo fictício e nunca abre conexão WhatsApp. Nenhum worker é iniciado. Todas as requisições do navegador fora do servidor local são bloqueadas. A operação só é iniciada na base descartável; não há transporte capaz de enviar. A base é removida ao final.

Cobertura: instalação nova pausada e guia de configuração, habilitação de grupo, tema com faixa de preço, link + tema pendente durante a pausa, link inválido, controle único Iniciar/Pausar, área Envios e responsividade nas três áreas em 375/768/1440px, sem exceções JavaScript nem requisições externas.

`evidence/results.json` e screenshots são substituídos em cada execução.

Esses testes não comprovam conexão/persistência de credenciais reais, WhatsApp Web, leitura real de grupos, envio real, autorização de afiliados nem garimpo nas lojas. Essas verificações dependem de integração e autorização próprias.
