const form = document.querySelector('#request-form');
const result = document.querySelector('#result');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  result.textContent = 'Envoi en cours…';
  try {
    const response = await fetch(form.action, { method: 'POST', body: new FormData(form) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Impossible d’envoyer votre demande.');
    form.reset();
    result.textContent = `Votre demande a bien été enregistrée. Référence : ${data.id}`;
  } catch (error) {
    result.textContent = error.message || 'Impossible d’envoyer votre demande. Réessayez.';
  } finally {
    button.disabled = false;
  }
});
