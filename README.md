# Jury Blanc

Entraînement à l'oral du concours de la gendarmerie avec un jury vocal (Gemini Live).
**Outil d'entraînement non officiel**, sans lien avec la Gendarmerie nationale.

- Appli web 100 % statique (GitHub Pages), installable sur téléphone et ordinateur.
- La clé API Gemini n'est **jamais** dans ce dépôt : chaque utilisateur la colle au premier lancement, elle reste sur son appareil.

## Fichiers modifiables
- `sujets.json` : les sujets d'actualité (question + contexte). **À mettre à jour régulièrement.** Les sujets marqués `"a_verifier": true` contiennent des faits à vérifier.
- `jury-prompt.md` : le comportement du jury.

## Réglages (⚙ dans l'appli)
Changer de clé, voix du jury, mode test (entretien de 2 min), indicateur de debug, modèles.
