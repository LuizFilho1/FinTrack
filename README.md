# FinTrack

Aplicação de controle financeiro com telas independentes para Dashboard,
Transações, Relatórios, Análise Inteligente, Metas e Configurações. No celular,
as principais rotas ficam na navegação inferior; as demais ficam no menu “Mais”.

Transações e metas são armazenadas no Firestore em
`users/{uid}/transactions` e `users/{uid}/goals`; as regras em
[`firestore.rules`](./firestore.rules) restringem a leitura e escrita ao UID
autenticado. O backend converte os tokens Firebase em cookies de sessão
`HttpOnly`, valida a sessão antes de servir a aplicação privada e protege os
endpoints com verificação de origem e CSRF.

## Contas e importações

Na rota **Contas e importações**, cadastre uma conta identificadora e selecione
um extrato OFX ou CSV (máximo de 5 MB e 400 transações). O arquivo é analisado
em memória pelo servidor; somente após a confirmação explícita as transações
revisadas e o histórico são gravados no Firestore. CSVs com cabeçalhos não
reconhecidos permitem associar manualmente as colunas de data, descrição, valor
e, opcionalmente, tipo. A categoria também é opcional: lançamentos sem seleção
são salvos como **Outros**. Revise as duplicidades antes de confirmar. O
histórico permite desfazer uma importação, removendo apenas as transações que
ela criou.

As coleções de contas, categorias personalizadas e histórico ficam sob
`users/{uid}`. O navegador não tem acesso direto às coleções de contas e
importações; o backend usa Firebase Admin e obtém o UID da sessão autenticada.
Publique as regras atualizadas de [`firestore.rules`](./firestore.rules) antes
de usar a aplicação. A interface e os testes locais não substituem a validação
no projeto Firebase configurado.

Para verificar localmente, inicie o servidor seguindo as instruções abaixo,
entre com uma conta Firebase, abra **Contas e importações**, crie uma conta,
selecione um extrato e confira a prévia editável. Confirme e verifique o
histórico, os totais e a opção de desfazer. Para exercitar o mapeamento manual,
use um CSV sintético com cabeçalhos como `posted,merchant,total`; não use
arquivos bancários reais em testes compartilhados.

## Configuração do Firebase

1. Crie um projeto no [Firebase Console](https://console.firebase.google.com/) e
   registre um app Web.
2. Em **Authentication → Sign-in method**, habilite **Email/Password** e
   **Google**. Configure o e-mail de suporte do Google. Habilite também a
   proteção contra enumeração de e-mails.
3. Em **Authentication → Settings → Authorized domains**, adicione os domínios
   usados pela aplicação, incluindo `localhost` e `127.0.0.1` no desenvolvimento.
4. Copie os valores públicos `apiKey`, `authDomain`, `projectId` e `appId` do
   app Web para [`js/firebase-config.js`](./js/firebase-config.js). São
   identificadores públicos do cliente; não coloque chaves de conta de serviço
   nem outros segredos nesse arquivo.
5. Crie o banco Firestore e publique as regras de [`firestore.rules`](./firestore.rules)
   na aba **Firestore Database → Rules**. Não use regras abertas para testes.
6. Configure credenciais **somente no servidor** para Firebase Admin SDK.
   Localmente, crie uma conta de serviço no Firebase Console, baixe o JSON fora
   do projeto e defina `GOOGLE_APPLICATION_CREDENTIALS` para o caminho absoluto
   desse arquivo. Defina também `GOOGLE_CLOUD_PROJECT` com o mesmo `projectId`
   configurado em [`js/firebase-config.js`](./js/firebase-config.js). Nunca
   versione nem sirva o JSON pelo servidor web.

## Executar

```bash
python3 -m pip install -r requirements.txt
export GOOGLE_APPLICATION_CREDENTIALS="/caminho/seguro/service-account.json"
export GOOGLE_CLOUD_PROJECT="fintrack-33b65" # projectId atual de js/firebase-config.js
export OPENAI_API_KEY="sua-chave-da-api" # opcional, para sugestões da IA
python3 server.py
```

Abra `http://127.0.0.1:8000`. Fora do Render, o servidor local escuta somente
em loopback; não o exponha diretamente à internet.

## Publicar no Render com Firebase

Nesta configuração, o **Render hospeda o site e o servidor Python no mesmo
endereço**; Firebase Authentication e Firestore continuam fornecendo login e
armazenamento. O endereço público será `*.onrender.com`, não `*.web.app`.
Manter a interface e a API no mesmo domínio evita configuração de CORS e
problemas com cookies entre sites. O container está definido em
[`Dockerfile`](./Dockerfile).

1. **Confira o Firebase.** No Firebase Console, habilite os métodos de login
   que deseja oferecer em **Authentication → Sign-in method**, publique
   [`firestore.rules`](./firestore.rules) e confirme que o app Web usa o projeto
   `fintrack-33b65`.
2. **Prepare o código para o Render.** O Render faz deploy conectando a um
   repositório Git. Crie um repositório no GitHub (pode ser privado) e envie o
   projeto. Não envie arquivos de conta de serviço, `.env` nem credenciais; os
   arquivos `.gitignore` e `.dockerignore` já excluem os padrões de chaves
   comuns. O [`js/firebase-config.js`](./js/firebase-config.js) contém
   configuração pública do Firebase, não uma chave Admin.
3. **Crie o serviço.** No Render Dashboard, selecione **New → Web Service**,
   conecte o repositório e escolha:
   - Runtime: **Docker** (usa o Dockerfile da raiz).
   - Instance type: **Free**.
   - Branch: a branch que contém o código, normalmente `main`.
   - Deixe Build Command e Start Command em branco para usar o Dockerfile.
4. **Configure a credencial Admin como segredo.** Na aba **Environment** do
   serviço, em **Secret Files**, adicione o conteúdo do JSON da conta de serviço
   Firebase Admin. Use o nome `fintrack-service-account.json`. Não coloque esse
   arquivo no GitHub. Em **Environment Variables**, configure:

   | Chave | Valor |
   | --- | --- |
   | `GOOGLE_APPLICATION_CREDENTIALS` | `/etc/secrets/fintrack-service-account.json` |
   | `GOOGLE_CLOUD_PROJECT` | `fintrack-33b65` |
   | `FINTRACK_PUBLIC_DEPLOYMENT` | `1` |
   | `FINTRACK_COOKIE_SECURE` | `1` |

   A conta de serviço deve pertencer ao mesmo projeto Firebase e ter permissões
   para Firebase Authentication Admin e Cloud Datastore User (Firestore). O
   Render disponibiliza o secret file em `/etc/secrets/`; o Dockerfile coloca o
   usuário do app no grupo necessário para lê-lo. Não defina `PORT`: o Render
   fornece essa variável automaticamente. Deixe `OPENAI_API_KEY` desconfigurada
   se não quiser permitir uso pago da análise por IA.
5. **Faça o primeiro deploy.** Clique em **Create Web Service**. Aguarde o build
   e o deploy; o Render mostrará uma URL `https://<nome>.onrender.com`.
6. **Autorize a URL no Firebase.** No Firebase Console, abra **Authentication →
   Settings → Authorized domains** e adicione somente o hostname
   `<nome>.onrender.com` (sem `https://`). Depois, teste cadastro/login,
   transações, importação e logout usando essa URL.
7. **Publique atualizações.** Envie as mudanças ao GitHub; com auto-deploy
   habilitado, o Render fará novo build. Teste o site depois de cada deploy.

### Limites do plano gratuito

O Render Free suspende o serviço após 15 minutos sem tráfego; ao voltar, a
primeira requisição pode levar cerca de um minuto. O plano inclui até 750 horas
de instância por mês e pode suspender serviços se os limites de uso forem
excedidos. O disco local é temporário; dados financeiros ficam no Firestore,
mas uma prévia de extrato não confirmada pode se perder quando o serviço dorme
ou reinicia. O Free é indicado pelo Render para testes e projetos pessoais, não
para aplicações de produção. Confira os limites atuais na
[documentação do Render](https://render.com/docs/free) e as cotas do
[Firebase Spark](https://firebase.google.com/pricing).

Se o endereço `web.app` for obrigatório, essa arquitetura não o fornece. O
Firebase Hosting com backend Python exige uma integração diferente; a opção
nativa documentada pelo Firebase usa Cloud Run e pode exigir faturamento.
Nunca envie arquivos de chave de conta de serviço, `.env` ou credenciais para
o repositório ou para o navegador.

Sem configuração válida de Firebase Web, Firebase Admin, Authentication e
Firestore, o login e o armazenamento em nuvem não estarão disponíveis. O
Firebase Web config não é uma credencial de servidor; a proteção dos dados é
feita por sessões verificadas no backend e pelas regras Firestore.

## Dados antigos do navegador

Os registros da versão anterior permanecem nas chaves antigas do LocalStorage.
Eles não são usados como armazenamento autenticado e não são migrados ou
excluídos automaticamente. Quando existirem, Configurações oferece exportação
separada dos registros antigos. Revise e mantenha uma cópia antes de qualquer
processo de migração futuro.

## Privacidade e análise

O navegador calcula métricas e gráficos. A análise opcional envia ao backend
somente agregados financeiros, sem descrições ou IDs individuais, para a API
configurada. Previsões são estimativas; sugestões da IA não alteram registros.

## Testes do backend

```bash
python3 -m unittest discover -s tests -v
```
