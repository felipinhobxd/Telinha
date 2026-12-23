# Proteção da branch `main`

A configuração de proteção é uma opção do repositório no GitHub, não um arquivo versionado. O conector usado para este trabalho consegue consultar as regras, mas não possui uma operação para alterá-las. A branch `main` estava sem proteção na revisão de 23/12/2026.

Configure uma regra em **Settings → Branches → Add branch protection rule**:

- **Branch name pattern:** `main`
- Ative **Require a pull request before merging**.
- Como o repositório é mantido por uma única pessoa, deixe o número de aprovações obrigatórias em **0**. Isso exige PR sem bloquear o próprio mantenedor.
- Ative **Require status checks to pass before merging** e selecione os onze checks:
  - `rust`
  - `web`
  - `edge`
  - `concurrency`
  - `windows`
  - `workflow-security`
  - `gitleaks`
  - `dependency-review`
  - `dependency-audit`
  - `codeql-js`
  - `codeql-rust`
- Ative **Require conversation resolution**.
- Deixe desativados **Allow force pushes** e **Allow deletions**.
- Ative a aplicação também para administradores, se a opção estiver disponível (**Do not allow bypassing the above settings**).

Não exija o job `release`: ele é intencionalmente ignorado em PRs e só roda quando uma tag `v*` é publicada.

Depois de salvar, confirme em **Settings → Branches** que a regra aparece aplicada à branch `main`. O fluxo de trabalho normal passa a ser abrir PR, esperar os onze checks de build e segurança e fazer squash merge.
