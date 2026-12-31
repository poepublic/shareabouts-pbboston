import { showModalPopup } from './modal-popup-view';

const MAX_SELECTIONS = Shareabouts.config.ballot.max_selections;

/**
 * Shuffle an array using the Fisher-Yates algorithm.
 * Returns a new array with the elements in random order.
 * @param {Array} array - The array to shuffle.
 * @returns {Array} A new array with the elements in random order.
 */
function shuffle(array) {
  if (!Array.isArray(array)) {
    return array;
  }

  const shuffled = array.slice();
  for (let i = shuffled.length - 1; i > 0; i--) { //
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  return shuffled;
}

export const BallotView = Backbone.View.extend({
  events: {
    'change .proposal-checkbox': 'updateBannerSummary',
    'click .selected-proposal-info': 'scrollToProposal',
    'click .selected-proposal-remove': 'removeSelection',
    'click #submit-ballot': 'openVoteConfirmModal',
    'click #vote-confirm-cancel': 'closeVoteConfirmModal',
    'submit form': 'submitVote',
    'click .ballot-progress-step': 'scrollToStep',
  },

  initialize: function (options) {
    this.app = options.app;
  },

  getBannerSummaryContext: function (count, remaining) {
    return _.extend({
      count: count,
      remaining: remaining,
      MAX_SELECTIONS: MAX_SELECTIONS,
      ballotEmpty: count === 0,
      ballotFull: count === MAX_SELECTIONS,
      isCheckingHasVoted: this.isCheckingHasVoted || false,
      hasVoted: this.hasVoted || false,
    }, this.options);
  },

  getBannerDetailsContext: function (title, amount, slug) {
    return _.extend({
      title: title,
      amount: amount,
      slug: slug,
    }, this.options);
  },

  // Update the list of selected proposals in the expanded ballot banner (details) every time a proposal is selected/deselected
  updateBannerDetails: function (selected) {
    const $list = this.$('.selected-proposals');
    selected.forEach(function (proposal) {
      const ballotDetailsTemplate = Handlebars.templates['sa_vote/includes/selected-proposal'];
      const context = this.getBannerDetailsContext(proposal.title, proposal.amount, proposal.slug);
      $list.append(ballotDetailsTemplate(context));
    }, this);
  },

  getTemplateContext: function() {
    return {
      ...this.options,
      ballot: {
        ...this.options.ballot,
        proposals: shuffle(this.options.ballot.proposals)
      }
    };
  },

  render: function () {
    const context = this.getTemplateContext();
    this.$el.html(Handlebars.templates['sa_vote/pages/ballot'](context));
    this.updateBannerSummary();
    this.setupScrollProgress();
    return this;
  },

  // Track which proposal card is in the middle of the viewport and reflect it in the scroll progress bar.
  // Steps are positional (step N = Nth card on the page), since the cards are shuffled on render.
  setupScrollProgress: function () {
    if (this.progressObserver) { this.progressObserver.disconnect(); }
    this.currentStep = undefined;

    this.cards = this.$('.proposal-card').toArray();
    this.steps = this.$('.ballot-progress-step').toArray();

    this.progressObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          this.setCurrentStep(this.cards.indexOf(entry.target));
        }
      });
    }, {
      // Only a band from 40% to 50% down the viewport counts; the card in it is "current"
      rootMargin: '-40% 0px -50% 0px',
    });

    this.cards.forEach((card) => this.progressObserver.observe(card));
    this.setCurrentStep(0);
  },

  setCurrentStep: function (index) {
    if (index === this.currentStep) { return; }
    this.currentStep = index;

    this.steps.forEach((step, i) => {
      step.classList.toggle('is-read', i < index);
      step.classList.toggle('is-current', i === index);
      if (i === index) { step.setAttribute('aria-current', 'step'); }
      else { step.removeAttribute('aria-current'); }
    });
  },

  // Mark the progress steps whose proposal cards are checked
  updateSelectedSteps: function () {
    const $steps = this.$('.ballot-progress-step');
    this.$('.proposal-card').each(function (i) {
      const checked = $(this).find('.proposal-checkbox').is(':checked');
      $steps.eq(i).toggleClass('is-selected', checked);
    });
  },

  scrollToStep: function (evt) {
    const index = $(evt.currentTarget).data('index');
    this.cards[index].scrollIntoView({ behavior: 'smooth', block: 'center' });
  },

  remove: function () {
    if (this.progressObserver) { this.progressObserver.disconnect(); }
    return Backbone.View.prototype.remove.apply(this, arguments);
  },

  getSelectedProposals: function () {
    return this.$('.proposal-checkbox:checked').map(function () {
      return { title: $(this).val(), amount: $(this).data('amount'), slug: $(this).data('slug') };
    }).get();
  },

  wait: function (ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  checkHasVoted: async function () {
    if (this.hasVoted === undefined) {
      if (this.isCheckingHasVoted) {
        await this.wait(100);
        return this.checkHasVoted();
      }

      this.isCheckingHasVoted = true;
      try {
        const response = await fetch(Shareabouts.bootstrapped.checkBallotEndpoint);
        const data = await response.json();
        this.hasVoted = data.exists;
      } catch (error) {
        showModalPopup({ content: Handlebars.templates['sa_vote/includes/ballot-check-voted-error']() });
      } finally {
        this.isCheckingHasVoted = false;
        if (this.hasVoted !== undefined) {
          this.updateBannerSummary();
        }
      }
    }
    return this.hasVoted;
  },

  updateBannerSummary: function () {
    const count = this.$('.proposal-checkbox:checked').length;
    const remaining = MAX_SELECTIONS - count;

    this.updateSelectedSteps();

    // Disable unchecked checkboxes if maximum proposals selected
    if (this.options.verified) {
      this.checkHasVoted()
      .then((hasVoted) => {
        if (!hasVoted) {
          this.$('.proposal-checkbox:not(:checked)').prop('disabled', count >= MAX_SELECTIONS);
        }
      })
      .catch((error) => {
        showModalPopup({ content: Handlebars.templates['sa_vote/includes/ballot-check-voted-error']() });
      });
    } else { this.$('.selected-proposals').text(''); }

    const ballotBannerTemplate = Handlebars.templates['sa_vote/includes/ballot-banner'];
    const context = this.getBannerSummaryContext(count, remaining);
    this.$('.ballot-banner-container').html(ballotBannerTemplate(context))

    // Insert / update selected proposals list
    const $list = this.$('.selected-proposals');
    $list.empty();

    if (count > 0) {
      // ballot banner only expands if 1 or more proposals selected
      this.$('.ballot-banner-verified-summary').removeClass('no-proposal-selections');

      const selected = this.getSelectedProposals();
      this.updateBannerDetails(selected);
    }
  },

  // Scroll to a proposal when it is selected in the ballot banner list
  scrollToProposal: function (evt) {
    const details = document.querySelector('.ballot-banner-details');
    details.open = false;

    const slug = $(evt.currentTarget).data('slug');
    const card = document.getElementById("proposal-card-" + slug);
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  },

  removeSelection: function (evt) {
    const slug = $(evt.currentTarget).data('slug');
    this.$(`.proposal-checkbox[data-slug="${slug}"]`).prop('checked', false);
    this.updateBannerSummary();

    const details = document.querySelector('.ballot-banner-details');
    const count = this.$('.proposal-checkbox:checked').length;
    if (count > 0) {details.open = true}
  },

  openVoteConfirmModal: function (evt) {
    // Don't trigger the form to submit yet.
    evt.preventDefault();

    // If the vote confirm dialog is already shown, don't show again.
    if (this.$('#vote-confirm-modal').length >= 1) {
      return;
    }

    const selected = this.getSelectedProposals();
    const modalTemplate = Handlebars.templates['sa_vote/includes/vote-confirm-modal'];
    this.$('form').append(modalTemplate({ proposals: selected }));

    const dialog = this.el.querySelector('#vote-confirm-modal');
    if (dialog) {
      dialog.addEventListener('close', () => dialog.remove(), { once: true });
      dialog.showModal();
    }
  },

  closeVoteConfirmModal: function () {
    const dialog = this.el.querySelector('#vote-confirm-modal');
    if (dialog?.open) {
      dialog.close();
    } else if (dialog) {
      dialog.remove();
    }
  },

  submitVote: async function (evt) {
    evt.preventDefault();

    const selected = this.getSelectedProposals();
    const endpoint = Shareabouts.bootstrapped.submitBallotEndpoint;

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ proposals: selected.map(p => p.slug) })
      });

      if (response.status >= 500) {
        return await this.onSubmitVoteServerError(response);
      }

      else if (response.status === 409) {
        return await this.onSubmitVoteDuplicateError(response);
      }

      else if (response.status === 403) {
        return await this.onSubmitVoteUnverifiedError(response);
      }

      else if (response.status >= 400) {
        return await this.onSubmitVoteClientError(response);
      }

      else if (response.ok) {
        return await this.onSubmitVoteSuccess(response);
      }

    } catch (error) {
      console.error('Error submitting vote:', error);
      alert('Something went wrong while submitting your vote.')
    }
  },

  goToSurvey: function () {
    window.app.navigate('/success', {trigger: true});
    window.scrollTo(0, 0);
  },

  onSubmitVoteSuccess: async function (response) {
    this.goToSurvey();
  },

  onSubmitVoteClientError: async function (response) {
    const data = await response.json();
    alert(data.label || 'Unknown error');
  },

  onSubmitVoteServerError: async function (response) {
    const data = await response.json();
    alert('Something went wrong while submitting your vote. Please try again later.');
  },

  onSubmitVoteDuplicateError: async function (response) {
    const data = await response.json();
    alert('It looks like you have already submitted a ballot.');
    this.goToSurvey();
  },

  onSubmitVoteUnverifiedError: async function (response) {
    const data = await response.json();
    alert('It looks like you are not verified as a voter.');
  },

});