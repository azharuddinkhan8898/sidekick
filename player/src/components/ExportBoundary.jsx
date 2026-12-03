import { Component } from 'react'

// A render error in an opened export goes back to the drop zone with a sentence, instead of a blank page.
export class ExportBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    this.props.onError(`This export couldn't be shown: ${(error && error.message) || error}.`)
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}
