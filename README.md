# Parte Diária Digital 2.4.28 — Vercel + PostgreSQL

Versão adaptada da 2.4.27 Windows, com interface e fluxos originais de lançamento, usuários, sessões, rascunhos, auditoria, finalização e impressão de partes. O banco começa vazio, sem cadastros operacionais pré-carregados. Não inclui dados de inventário original nem os documentos operacionais do ZIP Windows. O ambiente é para validação com dados não sensíveis até aprovação institucional, avaliação de segurança e capacidade.

## Implantação

1. Descompacte o ZIP. Envie os arquivos da raiz (incluindo api/, public/, package.json, package-lock.json, vercel.json) para um repositório **privado** no GitHub.
2. Na Vercel, importe o repositório como projeto. A configuração no vercel.json usa o runtime Node.js, sem framework, e entrega a interface estática da pasta public. Não altere desnecessariamente os comandos de instalação e build.
3. Crie um banco PostgreSQL (por exemplo, Neon via Marketplace da Vercel) e conecte-o ao projeto. A conta do banco precisa poder criar tabelas no schema padrão. Copie a URL de conexão para a variável DATABASE_URL. Também são aceitas POSTGRES_URL, DATABASE_URL_UNPOOLED ou POSTGRES_URL_NON_POOLING, nessa ordem de preferência depois de DATABASE_URL. Use TLS conforme a URL fornecida pelo provedor.
4. Em Settings > Environment Variables, configure ADMIN_LOGIN, ADMIN_PASSWORD e ADMIN_NAME com a configuração privada do administrador. Se for usar o agendamento diário, configure também CRON_SECRET com um valor longo e aleatório; o arquivo .env privado entregue separadamente já contém esse valor. NÃO publique arquivos de segredos junto ao código. Não use a variável PORT na Vercel.
5. Realize uma implantação nova depois de configurar todas as variáveis. Abra /health para verificar a conexão: deve retornar HTTP 200 e database: connected. Depois, abra o endereço principal e autentique-se.
6. A conta inicial só é criada quando ainda não existem usuários no banco. A senha fica protegida por scrypt e não aparece no JavaScript enviado ao navegador. Alterar ADMIN_PASSWORD depois dessa criação não redefine a senha existente: use a alteração de senha pela interface. Remova ADMIN_PASSWORD das variáveis após o primeiro acesso confirmado se a sua política de operação permitir.

## Armazenamento e segurança

- As tabelas pd_cloud_state e pd_cloud_backups são criadas automaticamente. Não é necessário importar um arquivo SQL.
- Sessões, tentativas de login, usuários, dados, rascunhos e histórico permanecem no banco entre invocações e novas implantações. Gravações são confirmadas somente após o commit no PostgreSQL.
- A sessão HTTP usa cookie HttpOnly, SameSite=Strict e Secure na Vercel. O token é armazenado como hash.
- Finalizações são armazenadas no banco. A página carrega o snapshot completo de uma parte arquivada apenas quando solicitado.
- O backup é realizado no primeiro acesso de cada dia ou via agendamento da Vercel às 06:00 UTC (03:00 de Brasília), com CRON_SECRET configurado. A geração manual permanece disponível. São mantidos os 90 backups recentes **no mesmo banco**, não uma cópia externa. Configure backups independentes oferecidos pelo provedor para recuperação de falhas do banco; teste a restauração.
- A pasta de rede, MINHAS PD'S no disco, a atualização por pasta compartilhada e os arquivos .bat do Windows foram substituídos pelas equivalentes funções de nuvem. Atualizações do aplicativo devem ser feitas por nova implantação.
- Esta versão conserva o esquema de estado documental original. A Vercel tem limite padrão de 4,5 MB em payloads de funções e o histórico pode crescer; a API limita o payload a 4 MB e carrega snapshots arquivados sob demanda. Faça testes de volume antes de qualquer utilização contínua. Pode ser necessário paginar auditoria e normalizar dados em futuras versões.
- As bibliotecas da interface via CDN do projeto original foram mantidas; é necessária uma auditoria de dependências, autenticação, privacidade e autorização antes de uso institucional.
- Não há importador automático dos arquivos locais da versão Windows. Este pacote não foi implantado nem conectado a um banco externo real. Teste apenas com dados não sensíveis; a infraestrutura deve ser aprovada antes de conter dados institucionais.

## Teste local

Node.js 22: instale as dependências com npm ci. Copie .env.example para .env e informe as variáveis de um banco de testes separado e credenciais de teste. Execute node --env-file=.env server.js e abra http://localhost:8787/. Nunca envie .env ao repositório.

npm test executa testes da lógica da aplicação com um repositório isolado em memória, apenas no ambiente de testes. O SQL de criação das tabelas, persistência, backup e rollback também foi exercitado separadamente em PostgreSQL embarcado (PGlite); isso não substitui o teste de conexão Neon. A versão executada não usa armazenamento em memória de fallback.

Em caso de erro 503: confirme DATABASE_URL (URL completa, sem aspas extras), ADMIN_LOGIN e ADMIN_PASSWORD se o banco estiver vazio, permissão de criação das tabelas e se a implantação foi feita após configurar as variáveis. O aplicativo falha de forma fechada caso o banco esteja indisponível.
